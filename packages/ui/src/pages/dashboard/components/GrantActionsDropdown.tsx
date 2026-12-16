import React from "react";
import { LuPencil, LuTrash, LuArchive, LuCheck, LuFilePen, LuMessageSquarePlus, LuCopy, LuListChecks } from "react-icons/lu";
import type { NOFO } from "../../../common/types/nofo";
import RowActionsMenu, { type RowAction } from "./RowActionsMenu";

interface GrantActionsDropdownProps {
  nofo: NOFO;
  onToggleStatus: () => void;
  onEdit: () => void;
  onEditSummary: () => void;
  onDelete: () => void;
  /** When true, every mutating action is out-of-scope for this admin and is hidden. */
  editDisabled?: boolean;
  /** State admin viewing a federal grant: offer state-scoped actions instead of edit/delete. */
  showStateActions?: boolean;
  onEditOverlay?: () => void;
  onPromoteToCopy?: () => void;
  /** Show "Custom questions" — an editable state grant the caller may edit. */
  showCustomQuestions?: boolean;
  onEditCustomQuestions?: () => void;
}

const GrantActionsDropdown = React.memo(function GrantActionsDropdown({
  nofo,
  onToggleStatus,
  onEdit,
  onEditSummary,
  onDelete,
  editDisabled = false,
  showStateActions = false,
  onEditOverlay,
  onPromoteToCopy,
  showCustomQuestions = false,
  onEditCustomQuestions,
}: GrantActionsDropdownProps) {
  // Out-of-scope actions are omitted rather than shown disabled, so the menu only
  // ever offers what the backend would actually accept.
  const actions: RowAction[] = [];
  if (!editDisabled) {
    actions.push(
      nofo.status === "active"
        ? { label: "Archive", icon: <LuArchive size={16} />, onSelect: onToggleStatus }
        : { label: "Mark active", icon: <LuCheck size={16} />, onSelect: onToggleStatus },
      { label: "Edit", icon: <LuPencil size={16} />, onSelect: onEdit },
      { label: "Edit requirements", icon: <LuFilePen size={16} />, onSelect: onEditSummary },
      { label: "Delete", icon: <LuTrash size={16} />, onSelect: onDelete, danger: true }
    );
  }
  if (showCustomQuestions) {
    actions.push({
      label: "Custom questions",
      icon: <LuListChecks size={16} />,
      onSelect: () => onEditCustomQuestions?.(),
      title: "Add questions applicants answer in Write application",
    });
  }
  if (showStateActions) {
    actions.push(
      {
        label: "State guidance",
        icon: <LuMessageSquarePlus size={16} />,
        onSelect: () => onEditOverlay?.(),
        title: "Add guidance shown only to your state's users",
      },
      {
        label: "Create state copy",
        icon: <LuCopy size={16} />,
        onSelect: () => onPromoteToCopy?.(),
        title: "Create your state's own editable copy of this federal grant",
      }
    );
  }

  return <RowActionsMenu label={`More actions for ${nofo.name}`} menuLabel={`Actions for ${nofo.name}`} actions={actions} />;
});

export default GrantActionsDropdown;
