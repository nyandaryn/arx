import { ArxProvider, ToastProvider } from '@arx/ui';
import { createRoot } from 'react-dom/client';
import '@arx/ui/styles.css';
import '../shared/extension.css';
import { extensionPlatform, RemoteVault } from '../shared/client.ts';
import { App } from './App.tsx';

async function start() {
  const vault = new RemoteVault();
  await vault.ready;
  const root = document.getElementById('root');
  if (!root) throw new Error('#root missing');
  createRoot(root).render(
    <ArxProvider vault={vault} platform={extensionPlatform}>
      <ToastProvider>
        <App />
      </ToastProvider>
    </ArxProvider>,
  );
}

void start();
