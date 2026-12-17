import { useNavigate } from "react-router";
import { signOutAndLeave } from "../../common/sign-out";
import { CHROME } from "../../common/chrome";
import type { ChromeLink } from "../../common/chrome-api";
import { useIdentity } from "../../hooks/use-identity";
import { LandingFooter } from "../../pages/landing/chrome";
import { useNavigationMenuButton } from "../navigation/navigation-context";
import { SIDEBAR_ID } from "../navigation/AppSidebar";
import { GovBanner } from "./GovIdentity";
import { FullFooter } from "./FullFooter";
import { useBranding } from "../../common/branding";

export function SiteBanner() {
  return CHROME.Banner ? <CHROME.Banner /> : <GovBanner />;
}

export function SiteFooter({ signedIn }: { signedIn: boolean }) {
  const { footer } = useBranding();
  if (CHROME.Footer) return <CHROME.Footer signedIn={signedIn} />;
  return footer.layout === "full" ? <FullFooter /> : <LandingFooter />;
}

export function PublicSiteHeader() {
  const navigate = useNavigate();
  if (!CHROME.Header) return null;
  return <CHROME.Header links={[]} navigate={navigate} signOut={() => navigate("/")} />;
}

export function AppSiteHeader() {
  const navigate = useNavigate();
  const { isAdmin, email } = useIdentity();
  const { showMenuButton, isDrawerOpen, toggleDrawer } = useNavigationMenuButton();

  if (!CHROME.Header) return null;
  const links: ChromeLink[] = [
    ...(isAdmin ? [{ label: "Admin dashboard", href: "/admin" }] : []),
    { label: "Profile", href: "/profile" },
  ];
  return (
    <CHROME.Header
      user={{ email, isAdmin }}
      links={links}
      navigate={navigate}
      signOut={() => void signOutAndLeave(() => navigate("/"))}
      menu={
        showMenuButton ? { expanded: isDrawerOpen, toggle: toggleDrawer, controlsId: SIDEBAR_ID } : undefined
      }
    />
  );
}
