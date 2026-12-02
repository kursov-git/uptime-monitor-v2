/// <reference types="@testing-library/jest-dom" />
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import Modal from '../components/Modal';

function Harness({ onClose }: { onClose?: () => void }) {
    const [open, setOpen] = useState(false);
    return (
        <>
            <button onClick={() => setOpen(true)}>Open</button>
            {open && (
                <Modal labelledBy="t" onClose={onClose ? () => { onClose(); setOpen(false); } : undefined}>
                    <h2 id="t">Title</h2>
                    <button>First</button>
                    <button>Last</button>
                </Modal>
            )}
        </>
    );
}

describe('Modal', () => {
    it('is a labelled modal dialog that takes focus and traps Tab', () => {
        render(<Harness onClose={vi.fn()} />);
        fireEvent.click(screen.getByText('Open'));

        const dialog = screen.getByRole('dialog', { name: 'Title' });
        expect(dialog).toHaveAttribute('aria-modal', 'true');
        expect(screen.getByText('First')).toHaveFocus();

        screen.getByText('Last').focus();
        fireEvent.keyDown(document, { key: 'Tab' });
        expect(screen.getByText('First')).toHaveFocus();

        fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
        expect(screen.getByText('Last')).toHaveFocus();
    });

    it('closes on Escape and returns focus to the opener', () => {
        const onClose = vi.fn();
        render(<Harness onClose={onClose} />);
        const opener = screen.getByText('Open');
        opener.focus();
        fireEvent.click(opener);

        fireEvent.keyDown(document, { key: 'Escape' });
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(opener).toHaveFocus();
    });

    it('ignores Escape when the dialog has no onClose', () => {
        render(<Harness />);
        fireEvent.click(screen.getByText('Open'));
        fireEvent.keyDown(document, { key: 'Escape' });
        expect(screen.getByRole('dialog')).toBeInTheDocument();
    });
});
