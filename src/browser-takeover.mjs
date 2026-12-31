import { request } from 'node:http';
import { z } from 'zod';
import { deviceIdentifier } from './task-registry.mjs';

export const takeoverPath = '/run/codex-bridge-test-live-control/mcp/browser.sock';
export const ownerEntryPath = /^\/b\/[a-f0-9]{32}\/$/;
const response = z.strictObject({
  origin: z.string(),
  path: z.string().regex(ownerEntryPath),
  state: z.enum(['idle','starting','held','reconnecting','ending','cleanupUnverified','unavailable']),
  lastOutcome: z.literal('ended').optional(),
  policy: z.strictObject({
    sessionTimeoutSeconds:z.number().int().positive().nullable(),
    reconnectTimeoutSeconds:z.number().int().positive(),
    disconnectDetectionSeconds:z.number().int().positive(),
    idleWarningSeconds:z.number().int().positive(),
    idleTimeoutSeconds:z.number().int().positive()
  }).optional()
});

export function createBrowserTakeover({ deviceId, instanceId, origin, socketPath = takeoverPath }) {
  const base = new URL(origin);
  if (base.protocol !== 'https:' || base.origin !== origin ||
      !deviceIdentifier.safeParse(deviceId).success || !deviceIdentifier.safeParse(instanceId).success) {
    throw new Error('Invalid browser takeover configuration');
  }
  function status() {
    return new Promise((resolve,reject)=>{
      const req = request({socketPath,agent:false,signal:AbortSignal.timeout(2500),path:'/status',method:'GET',
        headers:{'X-Takeover-Device':deviceId,'X-Takeover-Instance':instanceId,'X-Takeover-Policy':'2'}},res=>{
        if (res.statusCode!==200) {
          res.resume();
          reject(new Error('Takeover control unavailable'));
          return;
        }
        let body='';
        res.setEncoding('utf8');
        res.on('error',reject);
        res.on('data',part=>{
          body+=part;
          if (body.length>4096) req.destroy(new Error('Oversized takeover status'));
        });
        res.on('end',()=>{
          try {
            const result=response.parse(JSON.parse(body));
            if (result.origin!==origin) throw new Error('Wrong takeover endpoint');
            resolve({view:{url:base.origin+result.path,state:result.state,...(result.lastOutcome && {lastOutcome:result.lastOutcome})},
              policy:result.policy});
          } catch (error) { reject(error); }
        });
      });
      req.on('error',reject);
      req.end();
    });
  }
  return (mcp,envelope)=>{
    mcp.registerTool('codex_browser_takeover_status',{
      description:'Read the configured fixed HTTPS URL and browser takeover status for the verified Test device. '+
        'Share the URL with the owner after checking state. The owner opens the link and authenticates if prompted. '+
        'This tool is read-only and never starts, claims or ends browser control. It cannot access browser data.',
      inputSchema:z.strictObject({expectedDeviceId:deviceIdentifier}),
      annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false}
    },async ({expectedDeviceId})=>{
      if (expectedDeviceId!==deviceId) return {isError:true,...envelope({state:'scopeRejected'})};
      const result=await status().catch(()=>undefined);
      return envelope({enabled:true,available:result?.view.state==='idle',
        ...(result?.view ?? {state:'unavailable'}),requiresAuthentication:true,
        ...(result && (result.policy ?? {sessionTimeoutSeconds:3600,reconnectTimeoutSeconds:120}))});
    });
  };
}
