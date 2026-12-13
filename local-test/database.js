// Transaction-local search_path also works with transaction-pooling PostgreSQL proxies.
function scopedDatabase(pool,schema){
 if(!/^[a-z][a-z0-9_]{0,62}$/.test(schema))throw Error('Invalid local schema');
 const setScope='SET LOCAL search_path TO "'+schema+'"';
 return {async getClient(){const client=await pool.connect();return {async query(sql,params){const result=await client.query(sql,params);if(sql==='BEGIN')await client.query(setScope);return result;},release:()=>client.release()};},async query(sql,params){
  const client=await pool.connect();try{await client.query('BEGIN');await client.query(setScope);const result=await client.query(sql,params);await client.query('COMMIT');return result;}catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}
 }};
}
module.exports={scopedDatabase};
