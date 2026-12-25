import { redirect } from "next/navigation";
import { getStaffSession } from "@/lib/auth";
import { StaffShell } from "@/components/StaffShell";
import { AdminModelsView } from "@/components/AdminModelsView";

export default async function AdminModelsPage() {
  const staff = await getStaffSession();
  if (!staff) redirect("/login");
  if (staff.role !== "ADMIN") redirect("/interviewer");

  return (
    <StaffShell user={staff}>
      <AdminModelsView />
    </StaffShell>
  );
}
