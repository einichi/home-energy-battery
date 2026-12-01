import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDialogFocus } from "../../hooks/useDialogFocus";

export type AutomationConfirmation = {
  title: string;
  impact: string;
  confirmLabel: string;
  run: () => Promise<void>;
};

export function AutomationConfirmationDialog({ confirmation, close }: { confirmation: AutomationConfirmation; close: () => void }) {
  const { t } = useTranslation("automation");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const dismiss = useCallback(() => {
    if (!pending.current) close();
  }, [close]);
  const dialogRef = useDialogFocus<HTMLElement>(dismiss);

  const run = async () => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    try {
      await confirmation.run();
      close();
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" role="presentation">
      <section className="command-dialog panel" role="dialog" aria-modal="true" aria-labelledby="automation-confirm-title" aria-describedby="automation-confirm-impact" ref={dialogRef} tabIndex={-1}>
        <p className="eyebrow">{t("reviewAutomationChange")}</p>
        <h2 id="automation-confirm-title">{confirmation.title}</h2>
        <p className="impact-note" id="automation-confirm-impact">{confirmation.impact}</p>
        <div className="button-row dialog-actions">
          <button className="button secondary" type="button" disabled={busy} onClick={close}>{t("cancel")}</button>
          <button className="button primary" type="button" disabled={busy} onClick={() => void run()}>{busy ? t("applyingAutomationChange") : confirmation.confirmLabel}</button>
        </div>
      </section>
    </div>
  );
}
