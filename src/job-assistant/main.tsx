import React from 'react';
import ReactDOM from 'react-dom/client';
import { JobAssistantApp } from './JobAssistantApp.tsx';
import './styles.css';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <JobAssistantApp />
  </React.StrictMode>,
);
