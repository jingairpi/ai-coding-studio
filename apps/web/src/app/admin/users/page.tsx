import { redirect } from "next/navigation";
import { getStaffSession } from "@/lib/auth";
import { StaffShell } from "@/components/StaffShell";
import { AdminUsersView } from "@/components/AdminUsersView";

export default async function AdminUsersPage() {
  const staff = await getStaffSession();
  if (!staff) redirect("/login");
  if (staff.role !== "ADMIN") redirect("/interviewer");

  return (
    <StaffShell user={staff}>
      <AdminUsersView currentUserId={staff.userId} />
    </StaffShell>
  );
}
