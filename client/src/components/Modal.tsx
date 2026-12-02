import { useEffect, useRef, type ReactNode } from 'react';

const FOCUSABLE = [
    'a[href]',
    'button:not([disabled])',
    'input:not([disabled]):not([type="hidden"])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    '[tabindex]:not([tabindex="-1"])',
].join(',');

interface ModalProps {
    /** id of the heading that names the dialog */
    labelledBy: string;
    /** Escape and a click on the backdrop call it; omit for a dialog that must be answered. */
    onClose?: () => void;
    className?: string;
    overlayClassName?: string;
    testId?: string;
    overlayTestId?: string;
    /** Close on a backdrop click (default true when onClose is set). */
    closeOnOverlayClick?: boolean;
    children: ReactNode;
}

/**
 * Accessible dialog: role="dialog" + aria-modal, focus moves in on open, Tab
 * stays inside, Escape closes, focus returns to the opener on close.
 */
export default function Modal({
    labelledBy,
    onClose,
    className = 'modal',
    overlayClassName = 'modal-overlay',
    testId,
    overlayTestId,
    closeOnOverlayClick = true,
    children,
}: ModalProps) {
    const dialogRef = useRef<HTMLDivElement>(null);
    const onCloseRef = useRef(onClose);
    onCloseRef.current = onClose;

    useEffect(() => {
        const dialog = dialogRef.current;
        if (!dialog) return undefined;
        const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;

        // Respect an explicit autoFocus inside the dialog; otherwise focus the first control.
        if (!dialog.contains(document.activeElement)) {
            const first = dialog.querySelector<HTMLElement>(FOCUSABLE);
            (first ?? dialog).focus();
        }

        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape' && onCloseRef.current) {
                event.stopPropagation();
                onCloseRef.current();
                return;
            }
            if (event.key !== 'Tab') return;
            const items = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE));
            if (items.length === 0) {
                event.preventDefault();
                dialog.focus();
                return;
            }
            const first = items[0];
            const last = items[items.length - 1];
            if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first.focus();
            }
        };

        document.addEventListener('keydown', onKeyDown);
        return () => {
            document.removeEventListener('keydown', onKeyDown);
            opener?.focus?.();
        };
    }, []);

    return (
        <div
            className={overlayClassName}
            data-testid={overlayTestId}
            onClick={onClose && closeOnOverlayClick ? onClose : undefined}
        >
            <div
                ref={dialogRef}
                role="dialog"
                aria-modal="true"
                aria-labelledby={labelledBy}
                tabIndex={-1}
                className={className}
                data-testid={testId}
                onClick={(event) => event.stopPropagation()}
            >
                {children}
            </div>
        </div>
    );
}
