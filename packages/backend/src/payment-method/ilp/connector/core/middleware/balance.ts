import { Errors } from 'ilp-packet'
import { ILPContext, ILPMiddleware } from '../rafiki'
import {
  isTransferError,
  TransferError
} from '../../../../../accounting/errors'
import { Transaction, TransferType } from '../../../../../accounting/service'
import { Config as AppConfig } from '../../../../../config/app'
import { isConvertError } from '../../../../../rates/service'
const {
  CannotReceiveError,
  InsufficientLiquidityError,
  InternalError,
  TransferTimedOutError
} = Errors

export interface BalanceMiddlewareOptions {
  /**
   * The maximum time window (in milliseconds) that the connector is willing to
   * place funds on hold while waiting for the outcome of a transaction.
   */
  ilpMaxHoldWindowMs: number
}

export function createBalanceMiddleware({
  ilpMaxHoldWindowMs
}: BalanceMiddlewareOptions): ILPMiddleware {
  return async (
    {
      request,
      response,
      services,
      accounts,
      state,
      throw: ctxThrow
    }: ILPContext,
    next: () => Promise<void>
  ): Promise<void> => {
    const stopTimer = services.telemetry.startTimer('balance_middleware_next', {
      callName: 'balanceMiddleware:next'
    })
    const { amount } = request.prepare
    const logger = services.logger.child(
      { module: 'balance-middleware' },
      {
        redact: ['transferOptions.destinationAccount.http.outgoing.authToken']
      }
    )

    // Ignore zero amount packets
    if (amount === '0') {
      await next()
      stopTimer()
      return
    }

    const sourceAmount = BigInt(amount)
    const destinationAmountOrError = await services.rates.convertSource(
      {
        sourceAmount,
        sourceAsset: accounts.incoming.asset,
        destinationAsset: accounts.outgoing.asset
      },
      accounts.outgoing.tenantId
    )
    if (isConvertError(destinationAmountOrError)) {
      logger.error(
        {
          amount,
          destinationAmountOrError,
          sourceAsset: accounts.incoming.asset,
          destinationAsset: accounts.outgoing.asset
        },
        'Could not get rates'
      )
      throw new CannotReceiveError(
        `Exchange rate error: ${destinationAmountOrError}`
      )
    }
    const { amount: destinationAmount } = destinationAmountOrError

    request.prepare.amount = destinationAmount.toString()

    if (state.unfulfillable) {
      await next()
      stopTimer()
      return
    }

    // Update balances on prepare:
    const createPendingTransfer = async (): Promise<
      Transaction | undefined
    > => {
      const transferOptions = {
        sourceAccount: accounts.incoming,
        destinationAccount: accounts.outgoing,
        sourceAmount,
        destinationAmount,
        transferType: TransferType.TRANSFER,
        timeout: getPendingTransferTimeoutSeconds(
          request.prepare.expiresAt,
          ilpMaxHoldWindowMs
        )
      }
      const trxOrError =
        await services.accounting.createTransfer(transferOptions)

      if (isTransferError(trxOrError)) {
        logger.error(
          { transferOptions, transferError: trxOrError },
          'Could not create transfer'
        )
        switch (trxOrError) {
          case TransferError.InsufficientBalance:
          case TransferError.InsufficientLiquidity:
            throw new InsufficientLiquidityError(trxOrError)
          default:
            // TODO: map transfer errors to ILP errors
            ctxThrow(500, destinationAmountOrError.toString())
        }
      } else {
        stopTimer()
        return trxOrError
      }
    }

    if (state.streamDestination) {
      await next()
      stopTimer()
    }

    if (!state.streamDestination || response.fulfill) {
      // TODO: make this single-phase if streamDestination === true
      const trx = await createPendingTransfer()

      if (!state.streamDestination) {
        await next()
        stopTimer()
      }

      if (trx) {
        if (response.fulfill) {
          const postError = await trx.post()
          if (isTransferError(postError)) {
            logger.error(
              { transferError: postError, amount, destinationAmount },
              'Could not post pending transfer for fulfilled packet'
            )
            if (postError === TransferError.TransferExpired) {
              throw new TransferTimedOutError(
                'pending transfer expired before fulfill'
              )
            }
            throw new InternalError(`could not post transfer: ${postError}`)
          }
        } else {
          const voidError = await trx.void()
          if (isTransferError(voidError)) {
            logger.warn(
              { transferError: voidError, amount, destinationAmount },
              'Could not void pending transfer for rejected packet'
            )
          }
        }
      }
    }
  }
}

/**
 * The pending transfer must outlive the packet: a fulfill can be accepted any
 * time before the (outgoing) prepare expires, and posting after the hold has
 * lapsed fails. Returns the hold in seconds: at least the configured two-phase
 * timeout, and long enough to cover the packet's remaining lifetime (which the
 * outgoing pipeline caps at ilpMaxHoldWindowMs).
 */
export function getPendingTransferTimeoutSeconds(
  expiresAt: Date,
  ilpMaxHoldWindowMs: number
): number {
  const holdMs = Math.min(expiresAt.getTime() - Date.now(), ilpMaxHoldWindowMs)
  return Math.max(
    AppConfig.tigerBeetleTwoPhaseTimeout,
    Math.ceil(holdMs / 1000) + 1
  )
}
