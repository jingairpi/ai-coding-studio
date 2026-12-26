import { LoginForm } from "@/components/LoginForm";

export const dynamic = "force-dynamic";

export default function LoginPage() {
  const showDevQuickFill =
    process.env.NODE_ENV !== "production" ||
    process.env.AIS_ALLOW_TRUSTED_LOCAL_FALLBACK === "true";
  return <LoginForm showDevQuickFill={showDevQuickFill} />;
}
