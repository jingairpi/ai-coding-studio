import { redirect } from "next/navigation";
import { getStaffSession } from "@/lib/auth";
import { StaffShell } from "@/components/StaffShell";
import { AdminProblemsView } from "@/components/AdminProblemsView";

export default async function AdminProblemsPage() {
  const staff = await getStaffSession();
  if (!staff) redirect("/login");
  if (staff.role !== "ADMIN") redirect("/interviewer");

  return (
    <StaffShell user={staff}>
      <AdminProblemsView />
    </StaffShell>
  );
}
