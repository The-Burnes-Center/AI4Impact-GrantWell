import { Button, Spinner } from "react-bootstrap";

interface AuthSubmitButtonProps {
  loading: boolean;
  label: string;
  busyLabel: string;
}

export default function AuthSubmitButton({ loading, label, busyLabel }: AuthSubmitButtonProps) {
  return (
    <Button
      variant="primary"
      type="submit"
      aria-disabled={loading || undefined}
      className="gw-btn gw-btn--primary login-submit-button"
      aria-busy={loading}
    >
      {loading ? (
        <>
          <Spinner animation="border" size="sm" aria-hidden="true" className="me-2" />
          {busyLabel}
        </>
      ) : (
        label
      )}
    </Button>
  );
}
