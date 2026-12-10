import { data, type ActionFunctionArgs } from 'react-router'
import { useLoaderData, useNavigate } from 'react-router'
import { v4 } from 'uuid'
import { LiquidityDialog } from '~/components/LiquidityDialog'
import { getPeer, withdrawPeerLiquidity } from '~/lib/api/peer.server'
import { messageStorage, setMessageAndRedirect } from '~/lib/message.server'
import { amountSchema } from '~/lib/validate.server'
import { checkAuthAndRedirect } from '../lib/kratos_checks.server'
import { type LoaderFunctionArgs, type MetaFunction } from 'react-router'
import { z } from 'zod'

export const meta: MetaFunction = () => [
  { title: 'Withdraw Peer Liquidity - Rafiki Admin' }
]

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const cookies = request.headers.get('cookie')
  await checkAuthAndRedirect(request.url, cookies)

  const peerId = params.peerId

  const result = z.string().uuid().safeParse(peerId)
  if (!result.success) {
    throw data(null, { status: 400, statusText: 'Invalid peer ID.' })
  }

  const peer = await getPeer(request, { id: result.data })

  if (!peer) {
    throw data(null, { status: 400, statusText: 'Peer not found.' })
  }

  return data({ asset: peer.asset })
}

export default function PeerWithdrawLiquidity() {
  const navigate = useNavigate()
  const dismissDialog = () => navigate('..', { preventScrollReset: true })
  const { asset } = useLoaderData<typeof loader>()

  return (
    <LiquidityDialog
      onClose={dismissDialog}
      title='Withdraw peer liquidity'
      type='Withdraw'
      asset={{ code: asset.code, scale: asset.scale }}
    />
  )
}

export async function action({ request, params }: ActionFunctionArgs) {
  const session = await messageStorage.getSession(request.headers.get('cookie'))
  const peerId = params.peerId

  if (!peerId) {
    return setMessageAndRedirect({
      session,
      message: {
        content: 'Missing peer ID',
        type: 'error'
      },
      location: '.'
    })
  }

  const formData = await request.formData()
  const result = amountSchema.safeParse(formData.get('amount'))

  if (!result.success) {
    return setMessageAndRedirect({
      session,
      message: {
        content: 'Amount is not valid. Please try again!',
        type: 'error'
      },
      location: '.'
    })
  }

  const response = await withdrawPeerLiquidity(request, {
    peerId,
    amount: result.data,
    id: v4(),
    idempotencyKey: v4(),
    timeoutSeconds: BigInt(0)
  })

  if (!response?.success) {
    return setMessageAndRedirect({
      session,
      message: {
        content: 'Could not withdraw peer liquidity. Please try again!',
        type: 'error'
      },
      location: '.'
    })
  }

  return setMessageAndRedirect({
    session,
    message: {
      content: 'Withdrew peer liquidity',
      type: 'success'
    },
    location: '..'
  })
}
