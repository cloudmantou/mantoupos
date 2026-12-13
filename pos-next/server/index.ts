import Fastify from 'fastify';
import { pool } from './db.js';
import { BusinessError } from './http.js';
import { inventoryRoutes, registerRoutes } from './register.js';
import { orderRoutes } from './orders.js';
import { receiptRoutes } from './receipts.js';
import { refundRoutes } from './refunds.js';
import { shiftRoutes } from './shifts.js';
import { catalogAdminRoutes } from './catalog.js';
import { memberRoutes } from './members.js';
import { reportRoutes } from './reports.js';
import { hardwareRoutes } from './hardware.js';
import { elevationRoutes } from './elevation.js';
import { purchaseRoutes } from './purchases.js';

const app = Fastify({logger: {level:'info',redact:['req.headers.cookie','req.headers.authorization']}});
app.setErrorHandler((error, request, reply) => {
  if(error instanceof BusinessError) return reply.code(error.httpStatus).send(error.response());
  if(error instanceof SyntaxError || (error as {statusCode?:number}).statusCode===400) {
    return reply.code(400).send({code:'INVALID_REQUEST',message:'请求格式不正确'});
  }
  request.log.error({err:error},'POS request failed');
  return reply.code(500).send({code:'SERVER_ERROR',message:'处理结果未确认，请重新查询'});
});
await app.register(async api=>{
  api.addHook('onRequest',async request=>{
    if(!['GET','HEAD','OPTIONS'].includes(request.method) && request.headers['sec-fetch-site']==='cross-site') {
      throw new BusinessError(403,'ORIGIN_FORBIDDEN','不允许跨站操作');
    }
  });
  registerRoutes(api);
  elevationRoutes(api);
  inventoryRoutes(api);
  purchaseRoutes(api);
  orderRoutes(api);
  receiptRoutes(api);
  refundRoutes(api);
  shiftRoutes(api);
  catalogAdminRoutes(api);
  memberRoutes(api);
  reportRoutes(api);
  hardwareRoutes(api);
},{prefix:'/api/v1'});
await pool.query('SELECT id FROM stores LIMIT 1');
await app.listen({host:'127.0.0.1',port:3001});
