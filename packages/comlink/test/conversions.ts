import type * as Comlink from '../src'
import {DOMAIN, type Message, type ProtocolMessage, type RequestMachineContext} from '../src'
import type {Implementation} from './sim/scenario'

type Library = Pick<
  typeof Comlink,
  | 'createConnectionMachine'
  | 'createController'
  | 'createListenLogic'
  | 'createNode'
  | 'createNodeMachine'
  | 'createRequestMachine'
>

// The conversions of `@sanity/presentation-comlink@2.2.4`, which exchange the
// messages of `@sanity/channels` and rename their `connectionId` on every pass
const convertToComlinkEvent = (event: MessageEvent): MessageEvent<ProtocolMessage> => {
  const {data} = event
  if (
    data &&
    typeof data === 'object' &&
    'domain' in data &&
    'type' in data &&
    'from' in data &&
    'to' in data
  ) {
    if (data.domain === 'sanity/channels') {
      data.domain = DOMAIN
    }
    data.channelId = data.connectionId
    delete data.connectionId
  }
  return event
}

const sendAsChannelsMessage = <TSends extends Message>(
  {context}: {context: RequestMachineContext<TSends>},
  {message: {channelId, ...rest}}: {message: ProtocolMessage},
): void => {
  const message = {...rest, connectionId: channelId, domain: 'sanity/channels'}
  context.sources.forEach((source) => {
    source.postMessage(message, {targetOrigin: context.targetOrigin})
  })
}

/** The compatibility actors of that release, for the machines of `library` */
export const createReleasedCompatibilityActors = <TSends extends Message>(
  library: Pick<Library, 'createListenLogic' | 'createRequestMachine'>,
) => ({
  listen: library.createListenLogic(convertToComlinkEvent),
  requestMachine: library.createRequestMachine<TSends>().provide({
    actions: {'send message': sendAsChannelsMessage},
  }),
})

/** The peers of `library`, as Presentation and the previews it loads create them */
export const withReleasedConversions = (library: Library): Implementation => ({
  createController: (input) => {
    const controller = library.createController(input)
    return {
      ...controller,
      createChannel: <TSends extends Message, TReceives extends Message>(
        channel: Comlink.ChannelInput,
      ) =>
        controller.createChannel<TSends, TReceives>(
          channel,
          library.createConnectionMachine<TSends, TReceives>().provide({
            actors: createReleasedCompatibilityActors<TSends>(library),
          }),
        ),
    }
  },
  createNode: <TSends extends Message, TReceives extends Message>(input: Comlink.NodeInput) =>
    library.createNode<TSends, TReceives>(
      input,
      library.createNodeMachine<TSends, TReceives>().provide({
        actors: createReleasedCompatibilityActors<TSends>(library),
      }),
    ),
})
