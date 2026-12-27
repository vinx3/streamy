import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import './styles.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { createHttpClient, discoverToken, type StreamyClient } from './api/client.js';
import { createEditorStore } from './store/store.js';

async function pickClient(): Promise<StreamyClient> {
  // `?demo` runs against an in-memory daemon (no device, no API) for design work.
  if (new URLSearchParams(location.search).has('demo')) {
    const { FakeClient } = await import('./api/fake.js');
    return new FakeClient();
  }
  return createHttpClient({ token: discoverToken() });
}

const root = document.getElementById('root');
if (root) {
  void pickClient().then((client) => {
    const store = createEditorStore(client);
    createRoot(root).render(
      <StrictMode>
        <App store={store} client={client} />
      </StrictMode>,
    );
  });
}
