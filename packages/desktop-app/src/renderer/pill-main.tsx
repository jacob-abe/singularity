import React from 'react';
import { createRoot } from 'react-dom/client';
import { FloatingPill } from './components/FloatingPill';
import './pill-styles.css';

const root = createRoot(document.getElementById('pill-root')!);
root.render(<FloatingPill />);
