import {
  apiPath,
  EmailAuth,
  requestWithRetry,
  RestClient,
} from './rest-client.ts'
import {
  IotCredentialsResponse,
  IotDeviceInfo,
  IotTokenResponse,
  MemberResponse,
  Product,
} from '../shared/hatch-sleep-types.ts'
import { thingShadow as AwsIotDevice } from 'aws-iot-device-sdk'
import { logDebug, logError, logInfo } from '../shared/util.ts'
import { RestPlus } from './rest-plus.ts'
import { RestIot } from './rest-iot.ts'
import { RestMini } from './rest-mini.ts'
import { Restore } from './restore.ts'
import { BehaviorSubject } from 'rxjs'
import { IotDevice } from './iot-device.ts'

export interface ApiConfig extends EmailAuth {
  debug?: boolean
}

const knownProducts: Product[] = [
    Product.restPlus,
    Product.riot,
    Product.riotPlus,
    Product.restMini,
    Product.restore,
    Product.restoreIot,
    Product.restoreV4,
  ],
  ignoredProducts: Product[] = [
    // Known, but not supported
    Product.rest,
    Product.alexa,
    Product.grow,
    Product.answeredReader,
  ],
  // Refresh well inside the ~1 hour lifetime of the AWS Cognito credentials
  // baked into the signed websocket URL. At 8 hours the client spent roughly
  // seven of every eight holding expired credentials, so the SDK's own fast
  // reconnect - which replays that original URL - could not recover and every
  // drop fell through to iotClientDeadConnectionTimeout below
  iotClientRefreshPeriod = 50 * 60 * 1000,
  iotClientInitialRetryDelay = 30 * 1000,
  iotClientMaxRetryDelay = 5 * 60 * 1000,
  // How long a client may sit disconnected (close/offline without a
  // subsequent connect) before we stop trusting the SDK's built-in
  // reconnect - its retries reuse the original signed websocket URL,
  // whose Cognito credentials expire, so extended outages need a fresh
  // client with fresh credentials
  iotClientDeadConnectionTimeout = 10 * 60 * 1000

export class HatchBabyApi {
  public readonly config
  restClient

  constructor(config: ApiConfig) {
    this.config = config
    this.restClient = new RestClient(this.config)
  }

  getAccount() {
    return this.restClient.getAccount()
  }

  getMember() {
    return this.restClient.request<MemberResponse>({
      url: apiPath('service/app/v2/member'),
    })
  }

  async getIotDevices(...products: Product[]) {
    // Combine the user's products with the known products to ensure we get all devices
    const productFetchQueryString = products
        .map((product) => 'iotProducts=' + product)
        .join('&'),
      devices =
        (await this.restClient.request<IotDeviceInfo[] | null>({
          url: apiPath(
            'service/app/iotDevice/v2/fetch?' + productFetchQueryString,
          ),
        })) || []

    return devices
  }

  async createAwsIotClient() {
    logInfo('[API] Fetching IoT token...')
    const iotResponse = await this.restClient.request<IotTokenResponse>({
      url: apiPath('service/app/restPlus/token/v1/fetch'),
    })
    logInfo(
      `[API] Got IoT token, region: ${iotResponse.region}, endpoint: ${iotResponse.endpoint}`,
    )

    logInfo('[API] Getting AWS Cognito credentials...')
    const { Credentials: credentials } =
      await requestWithRetry<IotCredentialsResponse>({
        url: `https://cognito-identity.${iotResponse.region}.amazonaws.com`,
        method: 'POST',
        headers: {
          'content-type': 'application/x-amz-json-1.1',
          'X-Amz-Target': 'AWSCognitoIdentityService.GetCredentialsForIdentity',
        },
        json: {
          IdentityId: iotResponse.identityId,
          Logins: {
            'cognito-identity.amazonaws.com': iotResponse.token,
          },
        },
      })
    logInfo('[API] Got AWS credentials, creating MQTT client...')

    const mqttClient = new AwsIotDevice({
      protocol: 'wss',
      host: iotResponse.endpoint.replace('https://', ''),
      accessKeyId: credentials.AccessKeyId,
      secretKey: credentials.SecretKey,
      sessionToken: credentials.SessionToken,
    })

    logInfo('[API] MQTT client created')
    return mqttClient
  }

  async getOnIotClient() {
    // eslint-disable-next-line prefer-const
    let onIotClient: BehaviorSubject<AwsIotDevice> | undefined,
      recreateInProgress = false,
      retryDelay = iotClientInitialRetryDelay,
      retryTimer: ReturnType<typeof setTimeout> | undefined,
      deadConnectionTimer: ReturnType<typeof setTimeout> | undefined

    const clearDeadConnectionTimer = () => {
        if (deadConnectionTimer) {
          clearTimeout(deadConnectionTimer)
          deadConnectionTimer = undefined
        }
      },
      attachLifecycleHandlers = (mqttClient: AwsIotDevice) => {
        // Events from an ended, replaced client must not drive recovery for
        // the current one. Before the subject exists this client is the one
        // being created, so treat it as current.
        const isCurrent = () =>
          !onIotClient || onIotClient.getValue() === mqttClient

        mqttClient.on('connect', () => {
          if (!isCurrent()) {
            return
          }
          clearDeadConnectionTimer()
          retryDelay = iotClientInitialRetryDelay
        })

        const armDeadConnectionTimer = (event: string) => {
          if (!isCurrent() || deadConnectionTimer) {
            return
          }
          deadConnectionTimer = setTimeout(() => {
            deadConnectionTimer = undefined
            logError(
              `MQTT connection still down ${Math.round(iotClientDeadConnectionTimeout / 60000)} minutes after '${event}', recreating client with fresh credentials`,
            )
            // eslint-disable-next-line no-use-before-define
            recreateIotClient()
          }, iotClientDeadConnectionTimeout)
          deadConnectionTimer.unref?.()
        }

        mqttClient.on('close', () => armDeadConnectionTimer('close'))
        mqttClient.on('offline', () => armDeadConnectionTimer('offline'))

        mqttClient.on('error', (error) => {
          if (error.message.includes('(403)')) {
            logError('MQTT Client No Longer Authorized')
          } else {
            logError('MQTT Error:')
            logError(error)
          }

          if (isCurrent()) {
            // Back off before recreating so persistent WSS handshake failures
            // don't spin a tight Cognito + WSS reconnect storm.
            // eslint-disable-next-line no-use-before-define
            scheduleRecreate()
          }
        })
      },
      createNewIotClient = async (): Promise<AwsIotDevice> => {
        try {
          logDebug('Creating new MQTT Client')

          // Create the replacement BEFORE ending the previous client: if
          // creation fails mid-outage, the old client keeps the SDK's own
          // reconnect loop alive instead of leaving no client at all. The
          // old shape (end first, then create) is how the Feb 2026 outage
          // went silent for 5 days - creation failed after the only client
          // had already been ended, and nothing ever retried.
          const mqttClient = await this.createAwsIotClient()
          attachLifecycleHandlers(mqttClient)

          const previousMqttClient = onIotClient?.getValue()
          if (previousMqttClient) {
            try {
              previousMqttClient.end(true)
            } catch (e: unknown) {
              logError('Failed to end previous MQTT Client')
              logError(e)
            }
          }

          logDebug('Created new MQTT Client')
          return mqttClient
        } catch (e) {
          logError('Failed to Create an MQTT Client')
          logError(e)
          throw e
        }
      },
      scheduleRecreate = () => {
        if (recreateInProgress || retryTimer) {
          return
        }
        logError(
          `Retrying MQTT client creation in ${Math.round(retryDelay / 1000)}s`,
        )
        retryTimer = setTimeout(() => {
          retryTimer = undefined
          // eslint-disable-next-line no-use-before-define
          recreateIotClient()
        }, retryDelay)
        retryTimer.unref?.()
        retryDelay = Math.min(retryDelay * 2, iotClientMaxRetryDelay)
      },
      recreateIotClient = async () => {
        if (recreateInProgress) {
          return
        }
        recreateInProgress = true
        if (retryTimer) {
          clearTimeout(retryTimer)
          retryTimer = undefined
        }
        clearDeadConnectionTimer()

        try {
          const client = await createNewIotClient()
          // Do NOT reset retryDelay here — wait until 'connect' confirms the
          // WSS handshake succeeded so error-triggered recreations back off.
          onIotClient?.next(client)
        } catch (_) {
          // already logged; retry with backoff, forever - an extended outage
          // must not permanently kill the client
          recreateInProgress = false
          scheduleRecreate()
          return
        }
        recreateInProgress = false
      }

    onIotClient = new BehaviorSubject<AwsIotDevice>(await createNewIotClient())

    // Proactive credential rotation. A plain interval (not debounceTime on
    // the subject) so one failed refresh cannot permanently end the cycle,
    // and recreateIotClient retries failures with backoff on its own.
    const refreshInterval = setInterval(() => {
      recreateIotClient()
    }, iotClientRefreshPeriod)
    refreshInterval.unref?.()

    return onIotClient
  }

  async getDevices() {
    logInfo('[API] Fetching devices, member info, and creating IoT client...')
    const [devices, member, onIotClient] = await Promise.all([
      this.getIotDevices(...knownProducts),
      this.getMember(),
      this.getOnIotClient(),
    ])

    logInfo(`[API] Found ${devices.length} devices:`)
    devices.forEach((d) =>
      logInfo(`[API]   - ${d.name} (${d.product}) MAC: ${d.macAddress}`),
    )

    const createDevices = <T extends IotDevice<any>>(
      product: Product,
      Device: new (
        info: IotDeviceInfo,
        onClient: typeof onIotClient,
        restClient: RestClient,
      ) => T,
    ): T[] => {
      return devices
        .filter((device) => device.product === product)
        .map((info) => new Device(info, onIotClient, this.restClient))
    }

    for (const product of member.products) {
      if (
        !knownProducts.includes(product) &&
        !ignoredProducts.includes(product)
      ) {
        const debugMessage = this.config.debug
          ? ''
          : '. Set `"debug": true` in your config to see more device details.'
        logInfo('Unsupported Product Found: ' + product + debugMessage)

        if (this.config.debug) {
          this.getIotDevices(product)
            .then(async (unknownDevices) => {
              const debugDevices = unknownDevices.map(
                (device) => new IotDevice(device, onIotClient),
              )
              for (const device of debugDevices) {
                try {
                  logInfo(`Debug info for ${product} ${device.info.name}:`)
                  logInfo(
                    JSON.stringify(
                      {
                        ...device.info,
                        id: '***',
                        macAddress: '***',
                        thingName: '***',
                        memberId: '***',
                        email: '***',
                      },
                      null,
                      2,
                    ),
                  )
                  logInfo(`State for ${product} ${device.info.name}:`)
                  logInfo(
                    JSON.stringify(await device.getCurrentState(), null, 2),
                  )
                } catch (e) {
                  logError(
                    `Failed to get debug info for ${product} ${device.info.name}`,
                  )
                  logError(e)
                }
              }
            })
            .catch((error) => {
              logError('Failed to get debug info for ' + product)
              logError(error)
            })
        }
      }
    }

    return {
      restPluses: createDevices(Product.restPlus, RestPlus),
      restIots: createDevices(Product.riot, RestIot),
      restIotPluses: createDevices(Product.riotPlus, RestIot),
      restMinis: createDevices(Product.restMini, RestMini),
      restores: createDevices(Product.restore, Restore),
      restoreIots: createDevices(Product.restoreIot, RestIot),
      restoreV4s: createDevices(Product.restoreV4, RestIot),
    }
  }
}
