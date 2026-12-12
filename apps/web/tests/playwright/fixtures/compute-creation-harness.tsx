/** Test-only entry point. These are real page/components; only external APIs are mocked. */
import '../../../src/app.css';
import '../../../src/index.css';

import { QueryClientProvider } from '@tanstack/react-query';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';

import { AuthProvider } from '../../../src/components/AuthProvider';
import { queryClient } from '../../../src/lib/query-client';
import { Nodes } from '../../../src/pages/Nodes';

function Destination() {
  return <output data-testid="destination">{useLocation().pathname}</output>;
}

document.documentElement.dataset.uiTheme = 'sam';
createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={queryClient}>
    <AuthProvider>
      <MemoryRouter initialEntries={['/nodes']}>
        <main style={{ padding: 12, maxWidth: 1100, margin: 'auto' }}>
          <Routes>
            <Route path="/nodes" element={<Nodes />} />
            <Route path="*" element={<Destination />} />
          </Routes>
        </main>
      </MemoryRouter>
    </AuthProvider>
  </QueryClientProvider>
);
