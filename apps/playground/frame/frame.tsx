import {createNode, type Node, type ProtocolMessage, type WithoutResponse} from '@sanity/comlink'
import {startTransition, useCallback, useEffect, useState} from 'react'
import {createRoot} from 'react-dom/client'

import {Button} from '../app/components/Button'
import {Card} from '../app/components/Card'
import {MessageControls} from '../app/components/MessageControls'
import {MessageStack} from '../app/components/MessageStack'
import {Layout} from '../app/layout'
import {type ControllerMessage, type NodeMessage} from '../app/types'

function App() {
  const [status, setStatus] = useState('idle')
  const [received, setReceived] = useState<
    Array<ProtocolMessage<WithoutResponse<ControllerMessage>>>
  >([])
  const [buffered, setBuffered] = useState<Array<WithoutResponse<NodeMessage>>>([])

  const [node, setNode] = useState<Node<NodeMessage, ControllerMessage> | null>(null)

  const [started, setStarted] = useState(true)

  useEffect(() => {
    if (!started) return

    const node = createNode<NodeMessage, ControllerMessage>({
      name: 'iframe',
      connectTo: 'window',
    })

    startTransition(() => setNode(node))

    node.actor.on('message', (event) => {
      setReceived((prev) => [event.message, ...prev])
    })

    node.actor.on('buffer.added', (event) => {
      setBuffered((prev) => [event.message, ...prev])
    })

    node.actor.on('buffer.flushed', () => {
      setBuffered([])
    })

    node.onStatus(setStatus)

    return node.start()
  }, [started])

  const toggleActor = useCallback(() => {
    setStarted((started) => !started)
  }, [])

  const onSend = useCallback(
    async (message: string) => {
      if (!node) return
      try {
        const response = await node.fetch('node', {message})
        console.log('response!', response)
      } catch (error) {
        console.log('no response!', error)
      }
    },
    [node],
  )

  return (
    <div className="h-screen">
      <Card title="iFrame" status={started ? status : 'stopped'}>
        <MessageStack messages={received.length ? received : buffered} />
        <MessageControls onSend={onSend}>
          <Button onClick={toggleActor}>{started ? 'Force Stop' : 'Restart'} </Button>
        </MessageControls>
      </Card>
    </div>
  )
}

createRoot(document).render(
  <Layout>
    <App />
  </Layout>,
)
