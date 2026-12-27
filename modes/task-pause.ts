// A pause takes effect at a TaskRun checkpoint. It never interrupts an in-flight
// process or extends an approval deadline, and it releases on cancellation.
export class TaskPause {
  private requested=false;
  private release:(()=>void)|undefined;

  request() {
    this.requested=true;
    return this.release ? "Already paused." :
      "Pause requested at the next checkpoint. Existing approvals still expire.";
  }

  resume() {
    if (!this.requested) return false;
    this.requested=false;
    this.release?.();
    return true;
  }

  async checkpoint(signal:AbortSignal,notify:(paused:boolean)=>void) {
    while (this.requested) {
      signal.throwIfAborted();
      notify(true);
      try {
        await new Promise<void>(resolve=>{
          const finish=()=>{
            signal.removeEventListener("abort",finish);
            resolve();
          };
          this.release=finish;
          signal.addEventListener("abort",finish,{once:true});
        });
        signal.throwIfAborted();
      } finally {
        this.release=undefined;
        notify(false);
      }
    }
  }
}
