import type { FormEvent } from "react";
import { Button, Form } from "react-bootstrap";
import PasswordRequirementsList from "../PasswordRequirementsList";
import { PasswordRequirements } from "../auth-types";
import AuthSubmitButton from "./AuthSubmitButton";

interface NewPasswordStepProps {
  newPassword: string;
  showPassword: boolean;
  loading: boolean;
  passwordRequirements: PasswordRequirements;
  onNewPasswordChange: (value: string) => void;
  onShowPasswordChange: (checked: boolean) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onCancel: () => void;
  newPasswordErrorId?: string;
}

export default function NewPasswordStep({
  newPassword,
  showPassword,
  loading,
  passwordRequirements,
  onNewPasswordChange,
  onShowPasswordChange,
  onSubmit,
  onCancel,
  newPasswordErrorId,
}: NewPasswordStepProps) {
  return (
    <div className="login-form" role="region" aria-labelledby="auth-card-title">
      <Form onSubmit={onSubmit} aria-label="Set new password form" noValidate>
        <Form.Group className="mb-3">
          <Form.Label className="form-label" htmlFor="new-password-input">
            New password <span aria-hidden="true">*</span>
          </Form.Label>
          <Form.Control
            id="new-password-input"
            type={showPassword ? "text" : "password"}
            placeholder="Enter new password"
            value={newPassword}
            onChange={(event) => onNewPasswordChange(event.target.value)}
            readOnly={loading}
            autoComplete="new-password"
            required
            className="gw-input form-input"
            aria-required="true"
            aria-invalid={newPasswordErrorId ? true : undefined}
            aria-describedby={
              newPasswordErrorId
                ? `${newPasswordErrorId} new-password-requirements`
                : "new-password-requirements"
            }
          />
          <PasswordRequirementsList
            id="new-password-requirements"
            requirements={passwordRequirements}
          />
        </Form.Group>
        <div className="login-form-options">
          <Form.Check
            type="checkbox"
            id="new-password-show-checkbox"
            label="Show password"
            checked={showPassword}
            onChange={(event) => onShowPasswordChange(event.target.checked)}
            className="show-password-checkbox"
          />
        </div>
        <div className="login-form-actions">
          <AuthSubmitButton loading={loading} label="Set new password" busyLabel="Setting password..." />
        </div>
      </Form>
      <div className="login-form-footer">
        <Button
          variant="link"
          type="button"
          onClick={onCancel}
          disabled={loading}
          className="create-account-link auth-link"
        >
          Cancel
        </Button>
      </div>
    </div>
  );
}
