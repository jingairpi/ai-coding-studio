import { redirect } from "next/navigation";
import { getStaffSession } from "@/lib/auth";

export default async function HomePage() {
  const staff = await getStaffSession();
  if (!staff) {
    redirect("/login");
  }
  if (staff.role === "ADMIN") {
    redirect("/admin");
  }
  redirect("/interviewer");
}
