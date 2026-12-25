import { redirect } from "next/navigation";
import { getStaffSession } from "@/lib/auth";
import { StaffShell } from "@/components/StaffShell";
import { AdminAnalyticsView } from "@/components/AdminAnalyticsView";

export default async function AdminPage() {
  const staff = await getStaffSession();
  if (!staff) redirect("/login");
  if (staff.role !== "ADMIN") redirect("/interviewer");

  return (
    <StaffShell user={staff}>
      <AdminAnalyticsView />
    </StaffShell>
  );
}
