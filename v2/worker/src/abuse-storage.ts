import { getTenantStub } from "./tenant-rpc.ts";
import type { TenantDO } from "./tenant-do.ts";
import { ApiError, type Env, type RpcStub } from "./types.ts";

/** All stored objects are charged once per tenant/key, including pending writes. */
export function abuseMeteredBucket(env: Pick<Env, "TENANT_DO">, tenantId: string, bucket: R2Bucket): R2Bucket {
  const tenant=(): RpcStub<TenantDO> | null=>{
    try { return getTenantStub(env,tenantId); }
    catch {
      console.warn({event:"abuse_rpc_binding_unavailable",tenantId});
      return null;
    }
  };
  const reconcile=async(key:string)=>{
    try {
      const stub = tenant();
      if(!stub) return;
      const snapshot=await stub.getAbuseStorageReconciliation(key);
      if(snapshot.pending) return;
      const object=await bucket.head(key);
      await stub.reconcileAbuseStorage(key,snapshot.revision,object?.size??0);
    } catch {
      // The object operation succeeded. Retain its conservative reservation if
      // HEAD or accounting is unavailable; a later mutation can reconcile it.
      console.warn({event:"abuse_storage_reconciliation_failed",tenantId});
    }
  };
  return new Proxy(bucket, {
    get(target, property) {
      if(property === "put") return async (key: string, value: Parameters<R2Bucket["put"]>[1], options?: R2PutOptions) => {
        let bytes: number;
        if(typeof value === "string") bytes=new TextEncoder().encode(value).byteLength;
        else if(value instanceof Blob) bytes=value.size;
        else if(value instanceof ArrayBuffer) bytes=value.byteLength;
        else if(ArrayBuffer.isView(value)) bytes=value.byteLength;
        else if(value===null) bytes=0;
        else throw new ApiError(400,"object_length_required","Metered object writes require a known byte length");
        const stub = tenant();
        const token=stub ? await stub.beginAbuseStorageWrite(key,bytes) : "";
        if(!token) return target.put(key,value,options);
        // Keep the durable reservation if R2 fails: the request may have committed remotely.
        // A retry of the same key is free, and a rejected write never escapes the quota.
        try {
          const result=await target.put(key,value,options);
          if(result) await stub!.finishAbuseStorageWrite(token);
          else await stub!.cancelAbuseStorageWrite(token);
          await reconcile(key);
          return result;
        } catch(error) {
          await stub!.failAbuseStorageWrite(token).catch(()=>{});
          throw error;
        }
      };
      if(property === "delete") return async (keys:string|string[]) => {
        const stub = tenant();
        if(!stub) { await target.delete(keys); return; }
        const pending:Array<{key:string;token:string}>=[];
        try {
          for(const key of new Set(typeof keys==="string"?[keys]:keys)) {
            const token=await stub.beginAbuseStorageDelete(key);
            if(token) pending.push({key,token});
          }
        } catch(error) {
          for(const {token} of pending) await stub.cancelAbuseStorageWrite(token);
          throw error;
        }
        try {
          await target.delete(keys);
          for(const {key,token} of pending) {
            await stub.finishAbuseStorageWrite(token);
            await reconcile(key);
          }
        } catch(error) {
          for(const {token} of pending) await stub.failAbuseStorageWrite(token).catch(()=>{});
          throw error;
        }
      };
      const value=Reflect.get(target,property,target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
