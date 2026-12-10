import assert from 'assert'
import { Errors } from 'ilp-packet'
import { createILPContext } from '../../utils'
import { ZeroCopyIlpPrepare } from '../..'
import { createBalanceMiddleware } from '../../middleware'
import { getPendingTransferTimeout } from '../../middleware/balance'
import { TransferError } from '../../../../../../accounting/errors'
import { Config } from '../../../../../../config/app'
import {
  IncomingAccountFactory,
  OutgoingAccountFactory,
  IlpPrepareFactory,
  IlpFulfillFactory,
  IlpRejectFactory,
  RafikiServicesFactory
} from '../../factories'
const { InsufficientLiquidityError, TransferTimedOutError } = Errors

// TODO: make one peer to many account relationship
const aliceAccount = IncomingAccountFactory.build({ id: 'alice' })
const bobAccount = OutgoingAccountFactory.build({ id: 'bob' })
assert.ok(aliceAccount.id)
assert.ok(bobAccount.id)
const services = RafikiServicesFactory.build({})
const ctx = createILPContext({
  accounts: {
    get incoming() {
      return aliceAccount
    },
    get outgoing() {
      return bobAccount
    }
  },
  services
})
const { accounting, rates } = services

beforeEach(async () => {
  ctx.response.fulfill = undefined
  ctx.response.reject = undefined

  aliceAccount.balance = 100n
  bobAccount.balance = 0n

  await accounting.create(aliceAccount)
  await accounting.create(bobAccount)
})

describe('Balance Middleware', function () {
  const middleware = createBalanceMiddleware({ ilpMaxHoldWindowMs: 30_000 })

  it('fulfill response increments the balanceReceivable for the incoming peer and balancePayable for the outgoing peer', async () => {
    const prepare = IlpPrepareFactory.build({ amount: '100' })
    const fulfill = IlpFulfillFactory.build()
    ctx.request.prepare = new ZeroCopyIlpPrepare(prepare)
    const next = jest.fn().mockImplementation(() => {
      ctx.response.fulfill = fulfill
    })

    await expect(middleware(ctx, next)).resolves.toBeUndefined()

    expect(next).toHaveBeenCalledTimes(1)

    const aliceBalance = await accounting.getBalance(aliceAccount.id)
    expect(aliceBalance).toEqual(BigInt(0))

    const bobBalance = await accounting.getBalance(bobAccount.id)
    expect(bobBalance).toEqual(BigInt(100))
  })

  it('converts prepare amount to destination asset', async () => {
    const prepare = IlpPrepareFactory.build({ amount: '100' })
    const fulfill = IlpFulfillFactory.build()
    ctx.request.prepare = new ZeroCopyIlpPrepare(prepare)
    const next = jest.fn().mockImplementation(() => {
      ctx.response.fulfill = fulfill
    })
    const destinationAmount = BigInt(200)
    jest.spyOn(rates, 'convertSource').mockImplementationOnce(async () => ({
      amount: destinationAmount,
      scaledExchangeRate: 1
    }))

    await expect(middleware(ctx, next)).resolves.toBeUndefined()

    expect(prepare.amount).toEqual(destinationAmount.toString())
  })

  test.each`
    amount   | state                            | error                         | createTransfer | description
    ${'100'} | ${{}}                            | ${undefined}                  | ${true}        | ${'reject response does not adjust the account balances'}
    ${'0'}   | ${{}}                            | ${undefined}                  | ${false}       | ${'ignores 0 amount packets'}
    ${'200'} | ${{}}                            | ${InsufficientLiquidityError} | ${true}        | ${'insufficient liquidity throws T04'}
    ${'100'} | ${{ unfulfillable: true }}       | ${undefined}                  | ${false}       | ${'does not adjust account balances for unfulfillable outgoing packets'}
    ${'100'} | ${{ streamDestination: 'here' }} | ${undefined}                  | ${false}       | ${'does not adjust account balances for unfulfillable incoming packets'}
  `(
    '$description',
    async ({ amount, state, error, createTransfer }): Promise<void> => {
      const prepare = IlpPrepareFactory.build({ amount })
      const reject = IlpRejectFactory.build()
      ctx.request.prepare = new ZeroCopyIlpPrepare(prepare)
      ctx.state = state
      const next = jest.fn().mockImplementation(() => {
        ctx.response.reject = reject
      })

      const createTransferSpy = jest.spyOn(accounting, 'createTransfer')

      if (error) {
        await expect(middleware(ctx, next)).rejects.toBeInstanceOf(
          TransferTimedOutError
        )
        expect(next).not.toHaveBeenCalled()
      } else {
        await expect(middleware(ctx, next)).resolves.toBeUndefined()
        expect(next).toHaveBeenCalledTimes(1)
      }

      expect(createTransferSpy).toHaveBeenCalledTimes(createTransfer ? 1 : 0)

      const aliceBalance = await accounting.getBalance(aliceAccount.id)
      expect(aliceBalance).toEqual(BigInt(100))

      const bobBalance = await accounting.getBalance(bobAccount.id)
      expect(bobBalance).toEqual(BigInt(0))
    }
  )
  describe('pending transfer post fails', () => {
    test.each`
      postError
      ${TransferError.TransferExpired}
      ${TransferError.UnknownTransfer}
      ${TransferError.AlreadyVoided}
      ${TransferError.UnknownError}
    `(
      'rejects with R00 instead of passing on the fulfill when post returns $postError',
      async ({ postError }): Promise<void> => {
        const prepare = IlpPrepareFactory.build({ amount: '100' })
        const fulfill = IlpFulfillFactory.build()
        ctx.request.prepare = new ZeroCopyIlpPrepare(prepare)
        ctx.state = {}

        const post = jest.fn().mockResolvedValue(postError)
        jest.spyOn(accounting, 'createTransfer').mockResolvedValueOnce({
          post,
          void: jest.fn().mockResolvedValue(undefined)
        })
        const next = jest.fn().mockImplementation(() => {
          ctx.response.fulfill = fulfill
        })

        await expect(middleware(ctx, next)).rejects.toBeInstanceOf(
          TransferTimedOutError
        )

        expect(post).toHaveBeenCalledTimes(1)
        expect(ctx.response.fulfill).toBeUndefined()
      }
    )
  })

  describe('pending transfer timeout', () => {
    it('holds the transfer for at least the packet lifetime', async () => {
      const prepare = IlpPrepareFactory.build({
        amount: '100',
        expiresAt: new Date(Date.now() + 20_000)
      })
      ctx.request.prepare = new ZeroCopyIlpPrepare(prepare)
      ctx.state = {}
      const createTransferSpy = jest.spyOn(accounting, 'createTransfer')
      const next = jest.fn().mockImplementation(() => {
        ctx.response.fulfill = IlpFulfillFactory.build()
      })

      await expect(middleware(ctx, next)).resolves.toBeUndefined()

      expect(createTransferSpy).toHaveBeenCalledWith(
        expect.objectContaining({ timeout: 21 })
      )
    })

    it('caps the hold at the configured max hold window', async () => {
      const prepare = IlpPrepareFactory.build({
        amount: '100',
        expiresAt: new Date(Date.now() + 20_000)
      })
      ctx.request.prepare = new ZeroCopyIlpPrepare(prepare)
      ctx.state = {}
      const createTransferSpy = jest.spyOn(accounting, 'createTransfer')
      const next = jest.fn().mockImplementation(() => {
        ctx.response.fulfill = IlpFulfillFactory.build()
      })

      await expect(
        createBalanceMiddleware({ ilpMaxHoldWindowMs: 10_000 })(ctx, next)
      ).resolves.toBeUndefined()

      expect(createTransferSpy).toHaveBeenCalledWith(
        expect.objectContaining({ timeout: 11 })
      )
    })

    test.each`
      expiresInMs    | expected                                          | description
      ${20_000}      | ${21}                                             | ${'covers the remaining packet lifetime'}
      ${19_001}      | ${21}                                             | ${'rounds partial seconds up'}
      ${10 * 60_000} | ${31}                                             | ${'is capped at the max hold window'}
      ${1_000}       | ${Math.max(Config.tigerBeetleTwoPhaseTimeout, 2)} | ${'is at least the configured timeout'}
      ${-5_000}      | ${Config.tigerBeetleTwoPhaseTimeout}              | ${'uses the configured timeout for expired packets'}
    `('$description', ({ expiresInMs, expected }): void => {
      jest.useFakeTimers({ now: 1_700_000_000_000 })
      try {
        expect(
          getPendingTransferTimeout(new Date(Date.now() + expiresInMs), 30_000)
        ).toEqual(expected)
      } finally {
        jest.useRealTimers()
      }
    })
  })
})
