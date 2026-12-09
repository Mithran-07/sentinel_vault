import net from 'net';
it('ISOLATION external TCP denied before connection',()=>{expect(()=>net.createConnection({host:'idp.invalid',port:443})).toThrow('CP1A network guard');});
it('ISOLATION development database port denied',()=>{expect(()=>net.createConnection({host:'127.0.0.1',port:5432})).toThrow('CP1A network guard');});
it('ISOLATION test helper does not derive URL from development environment',()=>{
 const before=process.env.TEST_DATABASE_URL;delete process.env.TEST_DATABASE_URL;
 try{jest.isolateModules(()=>{expect(()=>require('../../lib/test-prisma')).toThrow('TEST_DATABASE_URL is not set');});}finally{process.env.TEST_DATABASE_URL=before;}
});
