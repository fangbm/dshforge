import React from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import Login from './Login.jsx';

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <Login />
  </React.StrictMode>
);
