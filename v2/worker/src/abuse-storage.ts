import { getTenantStub } from "./tenant-do.ts";
import { ApiError, type Env } from "./types.ts";

/** All stored objects are charged once per tenant/key, including pending writes. */
export function abuseMeteredBucket(env: Pick<Env, "TENANT_DO">, tenantId: string, bucket: R2Bucket): R2Bucket {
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
        const token=await getTenantStub(env,tenantId).beginAbuseStorageWrite(key,bytes);
        // Keep the durable reservation if R2 fails: the request may have committed remotely.
        // A retry of the same key is free, and a rejected write never escapes the quota.
        try {
          const result=await target.put(key,value,options);
          if(result) await getTenantStub(env,tenantId).finishAbuseStorageWrite(token);
          else await getTenantStub(env,tenantId).cancelAbuseStorageWrite(token);
          return result;
        } catch(error) {
          await getTenantStub(env,tenantId).failAbuseStorageWrite(token).catch(()=>{});
          throw error;
        }
      };
      if(property === "delete") return async (keys:string|string[]) => {
        await target.delete(keys);
        for(const key of typeof keys==="string"?[keys]:keys) await getTenantStub(env,tenantId).recordAbuseStorageSize(key,0);
      };
      const value=Reflect.get(target,property,target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
