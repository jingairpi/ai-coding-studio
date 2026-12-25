import { CandidateWorkspace } from "@/components/CandidateWorkspace";

export default async function CandidateInterviewPage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  return <CandidateWorkspace inviteToken={token} />;
}
