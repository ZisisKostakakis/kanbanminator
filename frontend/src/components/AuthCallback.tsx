import { useEffect, useState } from 'react';
import { useAuth } from '../context/AuthContext';

interface AuthCallbackProps {
  onSuccess: () => void;
  onError: (error: string) => void;
}

export function AuthCallback({ onSuccess, onError }: AuthCallbackProps) {
  const { login } = useAuth();
  const [status, setStatus] = useState<'loading' | 'success' | 'error'>('loading');

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const token = params.get('token');
    const error = params.get('error');

    if (error) {
      setStatus('error');
      onError(error);
      return;
    }

    if (token) {
      login(token)
        .then(() => {
          setStatus('success');
          // Clear URL params
          window.history.replaceState({}, document.title, '/');
          onSuccess();
        })
        .catch((err) => {
          setStatus('error');
          onError(err.message);
        });
    } else {
      setStatus('error');
      onError('No token received');
    }
  }, [login, onSuccess, onError]);

  return (
    <div className="min-h-screen bg-gray-900 flex items-center justify-center">
      <div className="text-center">
        {status === 'loading' && (
          <>
            <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-500 mx-auto mb-4"></div>
            <p className="text-gray-400">Signing you in...</p>
          </>
        )}
        {status === 'success' && (
          <>
            <div className="text-green-500 text-4xl mb-4">✓</div>
            <p className="text-gray-400">Success! Redirecting...</p>
          </>
        )}
        {status === 'error' && (
          <>
            <div className="text-red-500 text-4xl mb-4">✗</div>
            <p className="text-gray-400">Authentication failed</p>
          </>
        )}
      </div>
    </div>
  );
}
