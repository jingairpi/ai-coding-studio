import { redirect } from "next/navigation";
import { getStaffSession } from "@/lib/auth";
import { StaffShell } from "@/components/StaffShell";
import { InterviewerSessionView } from "@/components/InterviewerSessionView";

export default async function InterviewerSessionPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const staff = await getStaffSession();
  if (!staff) redirect("/login");
  const { id } = await params;

  return (
    <StaffShell user={staff}>
      <InterviewerSessionView sessionId={id} />
    </StaffShell>
  );
}
