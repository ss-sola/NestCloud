import { Module, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { ControlPlaneAuthGuard } from '../../guards/control-plane-auth.guard';
import { InstanceWeightForm } from '../../registry-center/form/instance-weight.form';
import { LeaseForm, RegisterInstanceForm } from '../../registry-center/form/register-instance.form';
import { RegistryController } from '../../registry-center/registry.controller';
import { RegistryService } from '../../registry-center/registry.service';

vi.mock('@nest-cloud/sdk', async (original) => ({
  ...(await original<typeof import('@nest-cloud/sdk')>()),
  getConfig: (_key: string, fallback: unknown) => fallback,
}));

@Module({ controllers: [RegistryController], providers: [RegistryService] })
class RegistryTestModule {}

it('用原有控制面凭证修改实例明细的权重，拒绝非法值和旧租约', async () => {
  const token = 'registry-test-token';
  // Vitest 的 TypeScript 转换不生成 Nest 注入及验证所需的设计类型元数据。
  Reflect.defineMetadata('design:paramtypes', [RegistryService], RegistryController);
  Reflect.defineMetadata(
    'design:paramtypes',
    [RegisterInstanceForm],
    RegistryController.prototype,
    'register',
  );
  Reflect.defineMetadata(
    'design:paramtypes',
    [InstanceWeightForm],
    RegistryController.prototype,
    'setWeight',
  );
  for (const action of ['heartbeat', 'unregister']) {
    Reflect.defineMetadata(
      'design:paramtypes',
      [String, LeaseForm],
      RegistryController.prototype,
      action,
    );
  }
  Reflect.defineMetadata('design:type', Number, InstanceWeightForm.prototype, 'weight');
  const app = await NestFactory.create(RegistryTestModule, { logger: false });
  app.useGlobalGuards(new ControlPlaneAuthGuard(token));
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  try {
    await app.init();
    const http = request(app.getHttpServer());
    const authorization = `Bearer ${token}`;
    const bootId = '1700000000000000-00000000-0000-4000-8000-000000000001';
    const register = () =>
      http
        .post('/registry/register')
        .set('Authorization', authorization)
        .send({ bootId, id: 'worker-a', name: 'worker', host: '127.0.0.1', port: 8080 })
        .expect(201);
    const readDetails = async () => {
      const { body } = await http
        .get('/registry/services')
        .set('Authorization', authorization)
        .expect(200);
      return body.data[0].instances[0] as { id: string; leaseId: string; weight: number };
    };
    await http
      .post('/registry/register')
      .set('Authorization', authorization)
      .send({ id: 'worker-a', name: 'worker', host: 'localhost', port: 8080 })
      .expect(400);
    await register();
    const { id, leaseId, weight } = await readDetails();
    expect(weight).toBe(100);
    for (const action of ['heartbeat', 'unregister']) {
      await http
        .post('/registry/' + action + '/' + id)
        .set('Authorization', authorization)
        .send({})
        .expect(400);
    }
    const heartbeat = await http
      .post('/registry/heartbeat/' + id)
      .set('Authorization', authorization)
      .send({ bootId, leaseId })
      .expect(201);
    expect(heartbeat.body.data).toEqual({ success: true });
    const payload = { id, leaseId, weight: 0 };
    const change = () => http.put('/registry/instance-weight').set('Authorization', authorization);

    await http.put('/registry/instance-weight').send(payload).expect(401);
    await change()
      .send({ ...payload, weight: false })
      .expect(400);
    await change()
      .send({ ...payload, weight: '' })
      .expect(400);
    await change()
      .send({ ...payload, weight: 1001 })
      .expect(400);
    await change().send(payload).expect(200);
    expect(await readDetails()).toMatchObject({ id, leaseId, weight: 0 });

    await http
      .post(`/registry/unregister/${id}`)
      .set('Authorization', authorization)
      .send({ leaseId, bootId })
      .expect(201);
    await change().send(payload).expect(404);
    await register();
    await change().send(payload).expect(409);
    expect(await readDetails()).toMatchObject({ id, weight: 100 });
  } finally {
    await app.close();
  }
});
