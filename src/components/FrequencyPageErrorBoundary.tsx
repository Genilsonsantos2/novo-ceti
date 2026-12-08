import { Component } from 'react';
import type { ErrorInfo, ReactNode } from 'react';

interface FrequencyPageErrorBoundaryProps {
  children: ReactNode;
}

interface FrequencyPageErrorBoundaryState {
  error: Error | null;
}

export class FrequencyPageErrorBoundary extends Component<
  FrequencyPageErrorBoundaryProps,
  FrequencyPageErrorBoundaryState
> {
  state: FrequencyPageErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): FrequencyPageErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('Falha ao renderizar o painel de frequência:', error, errorInfo);
  }

  render() {
    if (this.state.error) {
      return (
        <main className="mx-auto my-8 max-w-3xl rounded-2xl border border-red-200 bg-white p-6 shadow-sm dark:border-red-900/50 dark:bg-zinc-800">
          <h1 className="text-xl font-extrabold text-red-700 dark:text-red-300">Não foi possível abrir o painel de frequência</h1>
          <p className="mt-2 text-sm text-gray-700 dark:text-gray-300">O painel encontrou um erro ao exibir os dados do boletim.</p>
          <pre className="mt-3 overflow-x-auto whitespace-pre-wrap rounded-lg bg-red-50 p-3 text-xs text-red-900 dark:bg-red-950/40 dark:text-red-200">
            {this.state.error.message}
          </pre>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="mt-4 rounded-lg bg-red-700 px-4 py-2 text-sm font-bold text-white hover:bg-red-800"
          >
            Recarregar painel
          </button>
        </main>
      );
    }

    return this.props.children;
  }
}
