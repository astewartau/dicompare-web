import React, { useState, useEffect } from 'react';
import { Loader2, CheckCircle2, AlertCircle, X, ChevronDown, ChevronUp } from 'lucide-react';
import { usePyodide } from '../../contexts/PyodideContext';
import type { PythonPurpose } from '../../services/DicompareWorkerAPI';

/** What the loading is for, in the notification's words. */
const LOADING_TEXT: Record<PythonPurpose, string> = {
  rules: 'Loading Python for schema rules…',
  protocol: 'Loading Python for protocol files…',
  session: 'Loading Python to group this session…',
  editor: 'Loading Python to run your code…',
};

/**
 * Shown only while Python is loading for something the user is waiting for
 * (or that was started on their behalf, like schema rules), briefly once it
 * is ready, and on failure. Nothing on first load of the page: Python is not
 * loaded until it is needed.
 */
const PyodideLoadingNotification: React.FC = () => {
  const { status } = usePyodide();
  const [dismissed, setDismissed] = useState(false);
  const [minimized, setMinimized] = useState(false);
  const [showSuccess, setShowSuccess] = useState(false);

  // A new load shows the notification again.
  useEffect(() => {
    if (status.isLoading) {
      setDismissed(false);
      setShowSuccess(false);
    }
  }, [status.isLoading, status.purpose]);

  // Show the ready message briefly.
  useEffect(() => {
    if (status.isReady && !dismissed) {
      setShowSuccess(true);
      const timer = setTimeout(() => {
        setShowSuccess(false);
        setDismissed(true);
      }, 2000);
      return () => clearTimeout(timer);
    }
  }, [status.isReady, dismissed]);

  if (dismissed || (!status.isLoading && !showSuccess && !status.error)) {
    return null;
  }

  const title = status.purpose ? LOADING_TEXT[status.purpose] : 'Loading Python…';

  const getIcon = () => {
    if (status.error) {
      return <AlertCircle className="h-5 w-5 text-red-500" />;
    }
    if (!status.isLoading) {
      return <CheckCircle2 className="h-5 w-5 text-green-500" />;
    }
    return <Loader2 className="h-5 w-5 text-brand-500 animate-spin" />;
  };

  const getMessage = () => {
    if (status.error) {
      return 'Python could not be loaded';
    }
    if (!status.isLoading) {
      return 'Python ready';
    }
    return status.currentOperation || 'Loading…';
  };

  return (
    <div className="fixed bottom-4 right-4 z-50">
      <div className={`
        bg-surface-primary border border-border rounded-lg shadow-lg
        transition-all duration-200 ease-in-out
        ${minimized ? 'w-auto' : 'w-80'}
      `}>
        {/* Header */}
        <div className="flex items-center justify-between px-3 py-2 border-b border-border">
          <div className="flex items-center gap-2">
            {getIcon()}
            <span className="text-sm font-medium text-content-primary">
              {minimized
                ? (status.isLoading ? `${Math.round(status.progress)}%` : status.error ? 'Failed' : 'Ready')
                : (status.isLoading ? title : 'Python')}
            </span>
          </div>
          <div className="flex items-center gap-1">
            <button
              onClick={() => setMinimized(!minimized)}
              className="p-1 text-content-tertiary hover:text-content-secondary rounded"
            >
              {minimized ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
            </button>
            {!status.isLoading && (
              <button
                onClick={() => setDismissed(true)}
                className="p-1 text-content-tertiary hover:text-content-secondary rounded"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>

        {/* Content - only show when not minimized */}
        {!minimized && (
          <div className="px-3 py-2">
            <p className="text-xs text-content-secondary mb-2" data-testid="python-status">
              {getMessage()}
            </p>

            {/* Progress bar */}
            {status.isLoading && (
              <div className="w-full bg-surface-secondary rounded-full h-1.5">
                <div
                  className="bg-brand-500 h-1.5 rounded-full transition-all duration-300 ease-out"
                  style={{ width: `${status.progress}%` }}
                />
              </div>
            )}

            {/* Error details */}
            {status.error && (
              <p className="text-xs text-red-500 mt-1">
                {status.error}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default PyodideLoadingNotification;
