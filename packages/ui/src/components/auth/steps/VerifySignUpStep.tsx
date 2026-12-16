import type { FormEvent, ReactNode } from "react";
import { Button, Form, Spinner } from "react-bootstrap";
import StateField from "./StateField";

interface VerifySignUpStepProps {
  email: string;
  verificationCode: string;
  loading: boolean;
  onVerificationCodeChange: (value: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onResendCode: () => void;
  onBackToSignUp: () => void;
  verificationCodeErrorId?: string;
  turnstile?: ReactNode;
  /** Set when this browser lost the state picked at sign-up, so it's asked again here. */
  askState: boolean;
  stateCode: string;
  onStateChange: (value: string) => void;
  stateErrorId?: string;
}

export default function VerifySignUpStep({
  email,
  verificationCode,
  loading,
  onVerificationCodeChange,
  onSubmit,
  onResendCode,
  onBackToSignUp,
  verificationCodeErrorId,
  turnstile,
  askState,
  stateCode,
  onStateChange,
  stateErrorId,
}: VerifySignUpStepProps) {
  return (
    <div className="login-form" role="region" aria-labelledby="auth-card-title">
      <p className="auth-form-description">
        Enter the verification code sent to <strong>{email}</strong> to finish creating
        your account. If you don't see it, check your spam or junk folder.
      </p>
      <Form onSubmit={onSubmit} aria-label="Email verification form" noValidate>
        <Form.Group className="mb-3">
          <Form.Label className="form-label" htmlFor="signup-verification-code-input">
            Verification code <span aria-hidden="true">*</span>
          </Form.Label>
          <Form.Control
            id="signup-verification-code-input"
            type="text"
            placeholder="Enter 6-digit code"
            value={verificationCode}
            onChange={(event) => onVerificationCodeChange(event.target.value)}
            readOnly={loading}
            required
            className="gw-input form-input"
            inputMode="numeric"
            autoComplete="one-time-code"
            aria-required="true"
            aria-invalid={verificationCodeErrorId ? true : undefined}
            aria-describedby={verificationCodeErrorId}
          />
        </Form.Group>
        {askState && (
          <StateField
            id="verify-state-select"
            value={stateCode}
            disabled={loading}
            onChange={onStateChange}
            errorId={stateErrorId}
            withoutStateSites
          />
        )}
        {turnstile}
        <div className="login-form-actions">
          <Button
            variant="primary"
            type="submit"
            aria-disabled={loading || undefined}
            className="gw-btn gw-btn--primary login-submit-button"
          >
            {loading ? (
              <>
                <Spinner animation="border" size="sm" aria-hidden="true" className="me-2" />
                Verifying...
              </>
            ) : (
              "Verify email"
            )}
          </Button>
        </div>
      </Form>
      <div className="login-form-footer login-form-footer--split">
        <Button
          variant="link"
          type="button"
          onClick={onResendCode}
          aria-disabled={loading || undefined}
          className="create-account-link"
        >
          Resend code
        </Button>
        <Button
          variant="link"
          type="button"
          onClick={onBackToSignUp}
          disabled={loading}
          className="create-account-link"
        >
          Back
        </Button>
      </div>
    </div>
  );
}
