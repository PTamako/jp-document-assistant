import {runDueDocumentAiJobs} from './ai-jobs.js';
import {startCronDiagnostic,finishCronDiagnostic,pruneAiDiagnostics} from './ai-diagnostics.js';

// Uses the existing five-minute trigger. No additional scheduled invocation,
// R2 request, provider call or logging configuration is introduced.
export async function runDocumentAiScheduled(controller,env,ctx){
  const now=new Date();
  const diagnostic=await startCronDiagnostic(env.DB,controller?.scheduledTime);
  let processed=0,failed=false;
  try{
    const tasks=[runDueDocumentAiJobs(env,ctx)];
    // Preserve the existing daily OAuth retention pass; diagnostics share it.
    if(now.getUTCHours()===0&&now.getUTCMinutes()<5&&env.DB?.prepare){
      const cutoff=new Date(now.getTime()-60*60*1000).toISOString();
      tasks.push(env.DB.prepare(`DELETE FROM homeflow_oauth_pending
        WHERE expires_at<? AND status IN ('consumed','failed','pending')`).bind(cutoff).run());
      tasks.push(pruneAiDiagnostics(env.DB,now.getTime()));
    }
    const results=await Promise.allSettled(tasks);
    if(results[0].status==='fulfilled')processed=results[0].value;
    const rejected=results.find(result=>result.status==='rejected');
    if(rejected)throw rejected.reason;
    return processed;
  }catch(error){
    failed=true;
    throw error;
  }finally{
    await finishCronDiagnostic(env.DB,diagnostic,{failed,processed});
  }
}
