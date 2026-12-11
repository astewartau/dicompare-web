import React, { createContext, useContext, useState, useEffect } from 'react';
import { dicompareWorkerAPI, PythonPurpose } from '../services/DicompareWorkerAPI';

/**
 * Python (Pyodide) loading status for the page. Nothing loads Python here:
 * it is loaded on demand by DicompareWorkerAPI (schema rules, protocol files,
 * the rule editor), and this mirrors its progress for the notification.
 */
export interface PyodideStatus {
  isLoading: boolean;
  isReady: boolean;
  /** What Python is being loaded for. */
  purpose: PythonPurpose | null;
  progress: number;
  currentOperation: string;
  error: string | null;
}

interface PyodideContextType {
  status: PyodideStatus;
}

const PyodideContext = createContext<PyodideContextType | null>(null);

export const usePyodide = () => {
  const context = useContext(PyodideContext);
  if (!context) {
    throw new Error('usePyodide must be used within a PyodideProvider');
  }
  return context;
};

function toStatus(): PyodideStatus {
  const s = dicompareWorkerAPI.getPythonStatus();
  return {
    isLoading: s.loading,
    isReady: s.ready,
    purpose: s.purpose,
    progress: s.progress,
    currentOperation: s.message,
    error: s.error,
  };
}

export const PyodideProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [status, setStatus] = useState<PyodideStatus>(toStatus);

  useEffect(() => {
    setStatus(toStatus());
    return dicompareWorkerAPI.onPythonStatus(() => setStatus(toStatus()));
  }, []);

  return (
    <PyodideContext.Provider value={{ status }}>
      {children}
    </PyodideContext.Provider>
  );
};
