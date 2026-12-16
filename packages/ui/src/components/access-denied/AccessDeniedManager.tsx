import * as React from "react";
import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { Modal } from "../common/Modal";
import { ACCESS_DENIED_EVENT } from "../../common/access-denied";

const FALLBACK_MESSAGE = "This grant is not available for your state. Please contact an administrator to request access.";

export interface AccessDeniedPayload {
  message: string;
  cta?: { label: string; target: string };
}

interface AccessDeniedContextValue {
  showAccessDenied: (payload: AccessDeniedPayload) => void;
}

const AccessDeniedContext = createContext<AccessDeniedContextValue>({ showAccessDenied: () => {} });

export const useAccessDenied = () => useContext(AccessDeniedContext);

export const AccessDeniedProvider = ({
  children,
}: {
  children: React.ReactNode;
}) => {
  const [payload, setPayload] = useState<AccessDeniedPayload | null>(null);
  const navigate = useNavigate();

  const showAccessDenied = useCallback((next: AccessDeniedPayload) => {
    setPayload(next);
  }, []);

  useEffect(() => {
    function onAccessDenied(event: Event) {
      const detail = (event as CustomEvent).detail || {};
      setPayload({
        message: detail.message || FALLBACK_MESSAGE,
        cta: detail.cta,
      });
    }
    window.addEventListener(ACCESS_DENIED_EVENT, onAccessDenied);
    return () => window.removeEventListener(ACCESS_DENIED_EVENT, onAccessDenied);
  }, []);

  const hideAccessDenied = useCallback(() => {
    setPayload(null);
  }, []);

  const handleCta = useCallback(() => {
    const target = payload?.cta?.target || "/home";
    setPayload(null);
    navigate(target);
  }, [navigate, payload]);

  return (
    <AccessDeniedContext.Provider value={{ showAccessDenied }}>
      {children}
      <Modal
        isOpen={!!payload}
        onClose={hideAccessDenied}
        title="Grant not available for your state"
      >
        <div className="modal-form">
          <p className="modal-description" style={{ marginBottom: 16 }}>
            {payload?.message || FALLBACK_MESSAGE}
          </p>
          <div className="modal-actions">
            <button
              type="button"
              className="gw-btn gw-btn--secondary modal-button secondary"
              onClick={hideAccessDenied}
            >
              Close
            </button>
            <button
              type="button"
              className="gw-btn gw-btn--primary modal-button primary"
              onClick={handleCta}
            >
              {payload?.cta?.label || "Go back to home"}
            </button>
          </div>
        </div>
      </Modal>
    </AccessDeniedContext.Provider>
  );
};
