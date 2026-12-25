import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { I18nProvider } from './i18n/I18nContext.tsx';
import { ProcessingFeedbackProvider } from './context/ProcessingFeedbackContext.tsx';
import './index.css';

createRoot(document.getElementById('root')!).render(
  <I18nProvider>
    <ProcessingFeedbackProvider>
      <App />
    </ProcessingFeedbackProvider>
  </I18nProvider>,
);
