import type { FormEvent, ReactNode } from "react";
import { Button, Form } from "react-bootstrap";
import PasswordRequirementsList from "../PasswordRequirementsList";
import { PasswordRequirements } from "../auth-types";
import { SINGLE_STATE } from "../../../common/states";
import StateField from "./StateField";
import { signUpHandoffUrl, stateSiteFor, stateSiteName } from "../../../common/state-sites";
import AuthSubmitButton from "./AuthSubmitButton";

interface SignUpStepProps {
  email: string;
  password: string;
  confirmPassword: string;
  showPassword: boolean;
  stateCode: string;
  loading: boolean;
  passwordRequirements: PasswordRequirements;
  onEmailChange: (value: string) => void;
  onPasswordChange: (value: string) => void;
  onConfirmPasswordChange: (value: string) => void;
  onShowPasswordChange: (checked: boolean) => void;
  onStateChange: (value: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onSwitchToSignIn: () => void;
  emailErrorId?: string;
  passwordErrorId?: string;
  confirmPasswordErrorId?: string;
  stateErrorId?: string;
  turnstile?: ReactNode;
}

export default function SignUpStep({
  email,
  password,
  confirmPassword,
  showPassword,
  stateCode,
  loading,
  passwordRequirements,
  onEmailChange,
  onPasswordChange,
  onConfirmPasswordChange,
  onShowPasswordChange,
  onStateChange,
  onSubmit,
  onSwitchToSignIn,
  emailErrorId,
  passwordErrorId,
  confirmPasswordErrorId,
  stateErrorId,
  turnstile,
}: SignUpStepProps) {
  const stateSite = stateSiteFor(stateCode);
  const handoffUrl = stateSite && signUpHandoffUrl(stateSite, email);
  const goToStateSite = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (handoffUrl) window.location.assign(handoffUrl);
  };

  return (
    <div className="login-form" role="region" aria-labelledby="auth-card-title">
      <Form onSubmit={handoffUrl ? goToStateSite : onSubmit} aria-label="Create account form" noValidate>
        {!SINGLE_STATE && (
          <StateField
            id="signup-state-select"
            value={stateCode}
            disabled={loading}
            onChange={onStateChange}
            errorId={stateErrorId}
            showHelp={!stateSite}
          >
            <div aria-live="polite">
              {stateSite && (
                <div className="auth-state-site-note" id="signup-state-site-note">
                  {stateSite.logo && <img src={stateSite.logo} alt="" className="auth-state-site-note__mark" />}
                  <p>
                    <strong>{stateSiteName(stateSite)} has its own GrantWell.</strong> We’ll take you there to create your
                    account.
                  </p>
                </div>
              )}
            </div>
          </StateField>
        )}
        <Form.Group className="mb-3">
          <Form.Label className="form-label" htmlFor="signup-email-input">
            Email address <span aria-hidden="true">*</span>
          </Form.Label>
          <Form.Control
            id="signup-email-input"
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
        {!stateSite && (
          <>
          <Form.Group className="mb-3">
            <Form.Label className="form-label" htmlFor="signup-password-input">
              Password <span aria-hidden="true">*</span>
            </Form.Label>
            <Form.Control
              id="signup-password-input"
              type={showPassword ? "text" : "password"}
              placeholder="Enter password"
              value={password}
              onChange={(event) => onPasswordChange(event.target.value)}
              readOnly={loading}
              autoComplete="new-password"
              required
              className="gw-input form-input"
              aria-required="true"
              aria-invalid={passwordErrorId ? true : undefined}
              aria-describedby={
                passwordErrorId
                  ? `${passwordErrorId} password-requirements`
                  : "password-requirements"
              }
            />
            <PasswordRequirementsList
              id="password-requirements"
              requirements={passwordRequirements}
            />
          </Form.Group>
          <Form.Group className="mb-3">
            <Form.Label className="form-label" htmlFor="confirm-password-input">
              Confirm password <span aria-hidden="true">*</span>
            </Form.Label>
            <Form.Control
              id="confirm-password-input"
              type={showPassword ? "text" : "password"}
              placeholder="Re-enter password"
              value={confirmPassword}
              onChange={(event) => onConfirmPasswordChange(event.target.value)}
              readOnly={loading}
              autoComplete="new-password"
              required
              className="gw-input form-input"
              aria-required="true"
              aria-invalid={confirmPasswordErrorId ? true : undefined}
              aria-describedby={confirmPasswordErrorId}
            />
          </Form.Group>
          <div className="login-form-options">
            <Form.Check
              type="checkbox"
              id="signup-show-password-checkbox"
              label="Show password"
              checked={showPassword}
              onChange={(event) => onShowPasswordChange(event.target.checked)}
              className="show-password-checkbox"
            />
          </div>
          </>
        )}
        {!handoffUrl && turnstile}
        <div className="login-form-actions">
          {handoffUrl ? (
            <a href={handoffUrl} className="gw-btn gw-btn--primary btn btn-primary login-submit-button" aria-describedby="signup-state-site-note">
              Continue to GrantWell {stateSiteName(stateSite)}
            </a>
          ) : (
          <AuthSubmitButton loading={loading} label="Create account" busyLabel="Creating account..." />
          )}
        </div>
      </Form>
      <div className="login-form-footer login-form-footer--center">
        <span className="auth-footer-prompt">Have an account already?</span>
        <Button
          variant="link"
          type="button"
          onClick={onSwitchToSignIn}
          disabled={loading}
          className="create-account-link create-account-link--inline auth-link"
        >
          Sign in
        </Button>
      </div>
    </div>
  );
}
