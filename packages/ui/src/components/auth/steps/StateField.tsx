import type { ReactNode } from "react";
import { Form } from "react-bootstrap";
import { US_STATES } from "../../../common/states";
import { stateSiteFor } from "../../../common/state-sites";

interface StateFieldProps {
  id: string;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
  errorId?: string;
  /** Leave out states with their own GrantWell site: an account here can't be given one. */
  withoutStateSites?: boolean;
  /** Off while the children say something truer about the chosen state. */
  showHelp?: boolean;
  children?: ReactNode;
}

/** The user's state, required on a multi-state deployment: any US state, DC or territory. */
export default function StateField({ id, value, disabled, onChange, errorId, withoutStateSites, showHelp = true, children }: StateFieldProps) {
  const helpId = showHelp ? `${id}-help` : undefined;
  const states = withoutStateSites ? US_STATES.filter((s) => !stateSiteFor(s.code)) : US_STATES;
  return (
    <Form.Group className="mb-3">
      <Form.Label className="form-label" htmlFor={id}>
        State <span aria-hidden="true">*</span>
      </Form.Label>
      <Form.Select
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled}
        autoComplete="address-level1"
        required
        className="gw-input form-input"
        aria-required="true"
        aria-invalid={errorId ? true : undefined}
        aria-describedby={[errorId, helpId].filter(Boolean).join(" ") || undefined}
      >
        <option value="">Choose your state</option>
        {states.map((s) => (
          <option key={s.code} value={s.code}>{s.name}</option>
        ))}
      </Form.Select>
      {helpId && (
        <Form.Text id={helpId} muted>
          Choose your state to see federal grants plus state-specific grants for that state.
        </Form.Text>
      )}
      {children}
    </Form.Group>
  );
}
