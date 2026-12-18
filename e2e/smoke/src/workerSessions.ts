import { type Faro, getWebInstrumentations, initializeFaro } from '@grafana/faro-web-sdk';
import { TracingInstrumentation } from '@grafana/faro-web-tracing';

let faro: Faro | undefined;

self.addEventListener('message', ((event: MessageEvent) => {
  const port = event.ports[0]!;
  port.onmessage = async ({ data }) => {
    try {
      switch (data.command) {
        case 'init':
          faro = initializeFaro({
            app: { name: 'worker-sessions' },
            url: data.collector,
            isolate: true,
            batching: { enabled: true, sendTimeout: 20 },
            ...(data.metaSessionId ? { metas: [{ session: { id: data.metaSessionId } }] } : {}),
            instrumentations: [...getWebInstrumentations(), new TracingInstrumentation()],
          });
          break;
        case 'emit':
          faro?.api.pushEvent(`worker-event-${data.index ?? 0}`);
          break;
        case 'reset':
          faro?.api.resetSession();
          break;
        case 'set':
          faro?.api.setSession({ id: data.sessionId });
          break;
      }
      port.postMessage({ id: faro?.api.getSession()?.id });
    } catch (error) {
      port.postMessage({ error: String(error) });
    }
  };
  port.start();
}) as EventListener);
