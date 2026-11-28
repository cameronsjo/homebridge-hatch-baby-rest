import { RestPlusState, IotDeviceInfo } from '../shared/hatch-sleep-types.ts'
import { thingShadow as AwsIotDevice } from 'aws-iot-device-sdk'
import { BehaviorSubject, firstValueFrom, of, skip, Subject } from 'rxjs'
import { catchError, filter, timeout } from 'rxjs/operators'
import { logDebug, logError, logInfo } from '../shared/util.ts'
import { DeepPartial } from 'ts-essentials'

export function assignState<T = RestPlusState>(
  previousState: any,
  changes: any,
): T {
  const state = Object.assign({}, previousState)

  for (const key in changes) {
    const change = changes[key]
    if (
      change !== null &&
      typeof change === 'object' &&
      !Array.isArray(change)
    ) {
      // previousState can be undefined when the shadow has no reported section yet
      state[key] = assignState(previousState?.[key] || {}, change)
    } else {
      state[key] = change
    }
  }

  return state
}

export const MAX_IOT_VALUE = 65535

export function convertFromPercentage(percentage: number) {
  return Math.ceil((percentage / 100) * MAX_IOT_VALUE)
}

export function convertToPercentage(value: number) {
  return Math.floor((value * 100) / MAX_IOT_VALUE)
}

export class IotDevice<T> {
  private onCurrentState = new BehaviorSubject<T | null>(null)
  private get mqttClient() {
    return this.onIotClient.getValue()
  }
  private onStatusToken = new Subject<string>()
  private previousUpdatePromise: Promise<any> = Promise.resolve()

  onState = this.onCurrentState.pipe(
    filter((state): state is T => state !== null),
  )

  get id() {
    return this.info.id
  }

  get name() {
    return this.info.name
  }

  get macAddress() {
    return this.info.macAddress
  }

  public readonly info
  public readonly onIotClient

  constructor(info: IotDeviceInfo, onIotClient: BehaviorSubject<AwsIotDevice>) {
    this.info = info
    this.onIotClient = onIotClient
    onIotClient
      .pipe(skip(1))
      .subscribe((client) => this.registerMqttClient(client))

    this.registerMqttClient(onIotClient.getValue())
  }

  private registerMqttClient(mqttClient: AwsIotDevice) {
    const { thingName } = this.info
    let getClientToken: string

    logInfo(
      `[IotDevice] Registering MQTT client for ${this.name} (thingName: ${thingName})`,
    )

    mqttClient.on('close', () => {
      logError(`[IotDevice] MQTT client CLOSED for ${this.name}`)
    })

    mqttClient.on('offline', () => {
      logError(`[IotDevice] MQTT client OFFLINE for ${this.name}`)
    })

    mqttClient.on('error', (error: Error) => {
      logError(`[IotDevice] MQTT ERROR for ${this.name}: ${error.message}`)
    })

    mqttClient.on('reconnect', () => {
      logInfo(`[IotDevice] MQTT reconnecting for ${this.name}`)
    })

    mqttClient.on(
      'status',
      (
        topic,
        message,
        clientToken,
        status: { state: { desired: T; reported: T } },
      ) => {
        if (topic !== thingName) {
          return
        }

        logDebug(
          `[IotDevice] Received shadow status for topic: ${topic}, token: ${clientToken}`,
        )

        this.onStatusToken.next(clientToken)

        if (clientToken === getClientToken) {
          const { state } = status
          logInfo(`[IotDevice] Initial shadow state received for ${this.name}`)
          logDebug(
            `[IotDevice] Reported state: ${JSON.stringify(state.reported || 'null')}`,
          )
          logDebug(
            `[IotDevice] Desired state: ${JSON.stringify(state.desired || 'null')}`,
          )
          this.onCurrentState.next(assignState(state.reported, state.desired))
        } else {
          logDebug(
            `[IotDevice] Status response for update token: ${clientToken}`,
          )
        }
      },
    )

    mqttClient.on('foreignStateChange', (topic, message, s) => {
      if (topic !== thingName) {
        return
      }

      const currentState = this.onCurrentState.getValue()

      if (!currentState) {
        logDebug(
          `[IotDevice] Ignoring foreignStateChange - no initial state yet for ${this.name}`,
        )
        return
      }

      logDebug(`[IotDevice] foreignStateChange data: ${JSON.stringify(s)}`)
      logInfo(`[IotDevice] Applying foreign state change for ${this.name}`)
      this.onCurrentState.next(
        assignState(
          assignState(currentState, s.state.reported),
          s.state.desired,
        ),
      )
    })
    ;(mqttClient as any).on(
      'delta',
      (thingNameDelta: string, stateObject: any, clientToken: string) => {
        if (thingNameDelta !== thingName) {
          return
        }
        logDebug(
          `[IotDevice] Delta received for ${thingNameDelta}, token: ${clientToken}: ${JSON.stringify(stateObject)}`,
        )
      },
    )
    ;(mqttClient as any).on(
      'timeout',
      (thingNameTimeout: string, clientToken: string) => {
        if (thingNameTimeout !== thingName) {
          return
        }
        logError(
          `[IotDevice] TIMEOUT for ${thingNameTimeout}, token: ${clientToken}`,
        )
      },
    )

    // Attach connect handler synchronously to avoid missing the event.
    // Bounded by a 30s timeout and resolved if a newer client replaces this one
    // so a dead/replaced client can never permanently wedge previousUpdatePromise.
    const connectPromise = new Promise<void>((resolve) => {
      let settled = false,
        registered = false,
        connectTimeout: ReturnType<typeof setTimeout> | undefined
      const settle = (value?: Promise<any>) => {
          if (settled) return
          settled = true
          if (connectTimeout) {
            clearTimeout(connectTimeout)
            connectTimeout = undefined
          }
          resolve(value as any)
        },
        onConnect = () => {
          logInfo(`[IotDevice] MQTT CONNECTED for ${this.name}`)

          if (registered) {
            // SDK-internal reconnect on the same client: the thing is already
            // registered (re-registering errors), but the shadow may have
            // changed while we were disconnected - fetch it fresh
            const refetchToken = mqttClient.get(thingName)
            if (refetchToken) {
              getClientToken = refetchToken
              logInfo(
                `[IotDevice] Re-fetching shadow after reconnect for ${this.name} (token: ${refetchToken})`,
              )
            } else {
              logError(
                `[IotDevice] Shadow re-fetch after reconnect returned no token for ${this.name} (operation in progress?)`,
              )
            }
            return
          }
          registered = true

          mqttClient.register(thingName, {}, () => {
            logInfo(`[IotDevice] MQTT registered for thing: ${thingName}`)
            const token = mqttClient.get(thingName)
            if (!token) {
              logError(
                `[IotDevice] Initial shadow get returned no token for ${this.name}`,
              )
              settle()
              return
            }
            getClientToken = token
            logDebug(`[IotDevice] Got client token: ${getClientToken}`)
            settle(
              firstValueFrom(
                this.onStatusToken.pipe(
                  filter((t) => t === getClientToken),
                  timeout({ first: 30000 }),
                  catchError(() => {
                    logError(
                      `[IotDevice] Initial shadow status timed out after 30s for ${this.name}`,
                    )
                    return of(undefined)
                  }),
                ),
              ),
            )
          })
        }

      connectTimeout = setTimeout(() => {
        logError(
          `[IotDevice] MQTT connect/initial shadow fetch timed out after 30s for ${this.name}`,
        )
        settle()
      }, 30000)
      connectTimeout.unref?.()

      mqttClient.on('connect', onConnect)
      mqttClient.once('close', () => {
        if (!registered && this.mqttClient !== mqttClient) {
          settle()
        }
      })

      // Handle startup race where MQTT already connected before listener attached
      if (
        (mqttClient as any).connected ||
        (mqttClient as any).device?.connected
      ) {
        onConnect()
      }
    })

    this.previousUpdatePromise = this.previousUpdatePromise
      .catch((err) => {
        logError(
          `[IotDevice] Previous update promise error for ${this.name}: ${err}`,
        )
      })
      .then(() => connectPromise)
  }

  getCurrentState() {
    return firstValueFrom(this.onState)
  }

  update(update: DeepPartial<T>) {
    logInfo(
      `[IotDevice] update() called for ${this.name}: ${JSON.stringify(update)}`,
    )

    this.previousUpdatePromise = this.previousUpdatePromise
      .catch((err) => {
        logError(`[IotDevice] Previous promise error in update chain: ${err}`)
      })
      .then(() => {
        logDebug(`[IotDevice] Executing update for ${this.name}`)

        if (!this.mqttClient) {
          logError(
            `[IotDevice] CRITICAL: No MQTT Client for ${this.name}! Update cannot be sent.`,
          )
          return
        }

        logInfo(
          `[IotDevice] Sending MQTT update to thing: ${this.info.thingName}`,
        )
        const updateToken = this.mqttClient.update(this.info.thingName, {
          state: {
            desired: update,
          },
        })

        if (!updateToken) {
          logError(
            `[IotDevice] MQTT update returned no token for ${this.name}. Another update in progress? Payload: ${JSON.stringify(update)}`,
          )
          return
        }

        logInfo(`[IotDevice] MQTT update sent, token: ${updateToken}`)

        // Wait up to 30s; RxJS timeout cleanly unsubscribes onStatusToken and
        // cancels the timer on success (no leaked timers or subscribers).
        return firstValueFrom(
          this.onStatusToken.pipe(
            filter((token) => token === updateToken),
            timeout({ first: 30000 }),
            catchError(() => of(undefined)),
          ),
        ).then((result) => {
          if (result === undefined) {
            logError(
              `[IotDevice] MQTT update TIMED OUT after 30s for ${this.name}`,
            )
          } else {
            logInfo(`[IotDevice] MQTT update completed for ${this.name}`)
          }
          return result
        })
      })
  }
}
