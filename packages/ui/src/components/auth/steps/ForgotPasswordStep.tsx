import type { FormEvent } from "react";
import { Button, Form } from "react-bootstrap";
import AuthSubmitButton from "./AuthSubmitButton";

interface ForgotPasswordStepProps {
  email: string;
  loading: boolean;
  onEmailChange: (value: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onBackToSignIn: () => void;
  emailErrorId?: string;
}

export default function ForgotPasswordStep({
  email,
  loading,
  onEmailChange,
  onSubmit,
  onBackToSignIn,
  emailErrorId,
}: ForgotPasswordStepProps) {
  return (
    <div className="login-form" role="region" aria-labelledby="auth-card-title">
      <Form onSubmit={onSubmit} aria-label="Reset password form" noValidate>
        <Form.Group className="mb-3">
          <Form.Label className="form-label" htmlFor="forgot-email-input">
            Email address <span aria-hidden="true">*</span>
          </Form.Label>
          <Form.Control
            id="forgot-email-input"
            type="email"
            placeholder="Enter your email"
            value={email}
            onChange={(event) => onEmailChange(event.target.value)}
            readOnly={loading}
            autoComplete="email"
            required
            className="gw-input form-input"
            aria-required="true"
            aria-invalid={emailErrorId ? true : undefined}
            aria-describedby={emailErrorId}
          />
        </Form.Group>
        <div className="login-form-actions">
          <AuthSubmitButton loading={loading} label="Send verification code" busyLabel="Sending..." />
        </div>
      </Form>
      <div className="login-form-footer">
        <Button
          variant="link"
          type="button"
          onClick={onBackToSignIn}
          disabled={loading}
          className="create-account-link auth-link"
        >
          Back to sign in
        </Button>
      </div>
    </div>
  );
}
