import { redirect } from "next/navigation";
import { getStaffSession } from "@/lib/auth";
import { StaffShell } from "@/components/StaffShell";
import { InterviewerDashboard } from "@/components/InterviewerDashboard";

export default async function InterviewerPage() {
  const staff = await getStaffSession();
  if (!staff) redirect("/login");

  return (
    <StaffShell user={staff}>
      <InterviewerDashboard />
    </StaffShell>
  );
}
