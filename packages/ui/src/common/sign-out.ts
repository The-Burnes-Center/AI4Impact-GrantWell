import { signOut } from "aws-amplify/auth";

export async function signOutAndLeave(leave: () => void = () => window.location.assign("/")): Promise<void> {
  try {
    await signOut();
  } catch (error) {
    console.error("Error signing out:", error);
  } finally {
    leave();
  }
}
