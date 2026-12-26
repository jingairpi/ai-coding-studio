package gangscheduler

type NodeHealth string

const (
	HealthReady    NodeHealth = "READY"
	HealthCordoned NodeHealth = "CORDONED"
	HealthXIDError NodeHealth = "XID_ERROR"
)

type Priority string

const (
	PriorityReserved Priority = "RESERVED"
	PriorityOnDemand Priority = "ON_DEMAND"
	PrioritySpot     Priority = "SPOT"
)

type GpuNode struct {
	ID        string
	RackID    string
	TotalGPUs int
	FreeGPUs  int
	Health    NodeHealth
}

type JobSpec struct {
	ID       string
	TenantID string
	NumGPUs  int
	Priority Priority
}

type Allocation struct {
	JobID     string
	TenantID  string
	Priority  Priority
	ByNode    map[string]int
	TotalGPUs int
}
