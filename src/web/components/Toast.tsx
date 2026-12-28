import { useEffect } from 'react';

export interface ToastMessage {
  id: number;
  kind: 'success' | 'error' | 'info';
  text: string;
}

export function ToastBanner({
  toast,
  onClose,
}: {
  toast: ToastMessage | null;
  onClose: () => void;
}) {
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(onClose, toast.kind === 'error' ? 5000 : 2800);
    return () => clearTimeout(timer);
  }, [toast, onClose]);

  if (!toast) return null;

  const tone =
    toast.kind === 'error'
      ? 'border-red-200 bg-red-50 text-red-800'
      : toast.kind === 'success'
        ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
        : 'border-blue-200 bg-blue-50 text-blue-800';

  return (
    <div
      role="status"
      className={`fixed right-4 bottom-4 z-50 flex max-w-md items-center gap-3 rounded-lg border px-4 py-2.5 text-sm shadow-md ${tone}`}
    >
      <span className="break-words">{toast.text}</span>
      <button
        type="button"
        onClick={onClose}
        className="shrink-0 opacity-60 hover:opacity-100 cursor-pointer"
        aria-label="关闭提示"
      >
        ✕
      </button>
    </div>
  );
}
