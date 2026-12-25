import { redirect } from "next/navigation";
import { getStaffSession } from "@/lib/auth";
import { StaffShell } from "@/components/StaffShell";
import { AdminBrandingView } from "@/components/AdminBrandingView";

export default async function AdminBrandingPage() {
  const staff = await getStaffSession();
  if (!staff) redirect("/login");
  if (staff.role !== "ADMIN") redirect("/interviewer");

  return (
    <StaffShell user={staff}>
      <AdminBrandingView />
    </StaffShell>
  );
}
