import { createRoot } from 'react-dom/client';

import App from './App';
import { ConsoleProvider } from './store';
import './styles/tokens.css';
import './styles/global.css';

const rootElement = document.getElementById('root');

if (!rootElement) {
  throw new Error('DSH MCP Nexus: #root mount element is missing');
}

if (!document.documentElement.dataset.density) {
  document.documentElement.dataset.density = 'comfortable';
}

createRoot(rootElement).render(
  <ConsoleProvider>
    <App />
  </ConsoleProvider>,
);
