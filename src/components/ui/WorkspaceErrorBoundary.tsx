import React from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';

interface WorkspaceErrorBoundaryProps {
  children: React.ReactNode;
  sectionLabel?: string;
  onRecover?: () => void;
  title?: string;
  subtitle?: string;
  recoverLabel?: string;
}

interface WorkspaceErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

export class WorkspaceErrorBoundary extends React.Component<
  WorkspaceErrorBoundaryProps,
  WorkspaceErrorBoundaryState
> {
  constructor(props: WorkspaceErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, errorMessage: '' };
  }

  static getDerivedStateFromError(error: Error): WorkspaceErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message || 'Unexpected rendering error',
    };
  }

  componentDidCatch(error: Error) {
    console.error('[WorkspaceErrorBoundary]', this.props.sectionLabel ?? 'workspace', error);
  }

  handleRecover = () => {
    this.setState({ hasError: false, errorMessage: '' });
    this.props.onRecover?.();
  };

  render() {
    if (this.state.hasError) {
      return (
        <div
          role="alert"
          className="rounded-xl border border-rose-500/40 bg-rose-950/30 p-6 text-slate-100 space-y-3"
        >
          <div className="flex items-center gap-2 text-rose-300 font-semibold text-sm">
            <AlertTriangle className="w-5 h-5 shrink-0" />
            <span>{this.props.title || 'This section encountered an unexpected error'}</span>
          </div>
          <p className="text-xs text-slate-300">
            {this.props.subtitle ||
              'Any unsaved workbook edits were automatically rescued locally. Click below to recover this view cleanly.'}
          </p>
          {this.state.errorMessage && (
            <pre className="rounded bg-slate-950/70 border border-slate-800 px-3 py-2 text-[11px] font-mono text-rose-200 overflow-x-auto dir-ltr">
              {this.state.errorMessage}
            </pre>
          )}
          <button
            type="button"
            onClick={this.handleRecover}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            {this.props.recoverLabel || 'Recover / Reload Section'}
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
