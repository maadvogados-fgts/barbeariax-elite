require('dotenv').config();
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const compression = require('compression');
const rateLimit = require('express-rate-limit');
const morgan = require('morgan');
const Database = require('better-sqlite3');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const path = require('path');
const fs = require('fs');

// ==================== CONFIGURAÇÃO ====================
const CONFIG = {
  port: process.env.PORT || 3000,
  dbPath: process.env.DB_PATH || './data/barbeariax.db',
  jwtSecret: process.env.JWT_SECRET || 'fallback-secret-change-me',
  jwtExpires: process.env.JWT_EXPIRES_IN || '8h',
  env: process.env.NODE_ENV || 'development',
  allowedOrigins: process.env.ALLOWED_ORIGINS === '*' ? '*' : (process.env.ALLOWED_ORIGINS || '').split(',')
};

const app = express();

// ==================== MIDDLEWARE ESSENCIAIS ====================
app.set('trust proxy', true); // CRÍTICO: Railway/Heroku
app.disable('x-powered-by'); // Segurança: ocultar framework

// Compressão
app.use(compression());

// Segurança
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:", "https:"]
    }
  },
  hsts: { maxAge: 31536000, includeSubDomains: true }
}));

// CORS
app.use(cors({
  origin: CONFIG.allowedOrigins === '*' ? '*' : CONFIG.allowedOrigins,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

// Body parsing
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Logging
app.use(morgan(CONFIG.env === 'production' ? 'combined' : 'dev'));

// Rate limiting global
const globalLimiter = rateLimit({
  windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000,
  max: parseInt(process.env.RATE_LIMIT_MAX_REQUESTS) || 100,
  message: { success: false, error: 'Muitas requisições. Aguarde alguns minutos.' },
  standardHeaders: true,
  legacyHeaders: false,
  validate: false // Desabilitar validação do trust proxy
});
app.use('/api/', globalLimiter);

// Rate limiting para login (mais restritivo)
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: { success: false, error: 'Muitas tentativas de login. Aguarde 15 minutos.' },
  validate: false // Desabilitar validação do trust proxy
});

// Static files
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: CONFIG.env === 'production' ? '1d' : 0,
  etag: true
}));

// ==================== DATABASE SETUP ====================
let db;

function initializeDatabase() {
  console.log('🔧 Inicializando banco de dados...');
  
  try {
    // Garantir diretório
    const dbDir = path.dirname(CONFIG.dbPath);
    if (!fs.existsSync(dbDir)) {
      fs.mkdirSync(dbDir, { recursive: true });
    }

    // Conectar
    db = new Database(CONFIG.dbPath);
    db.pragma('journal_mode = WAL'); // Performance
    db.pragma('foreign_keys = ON'); // Integridade
    db.pragma('synchronous = NORMAL'); // Balance segurança/performance
    
    console.log('✓ Conexão estabelecida');

    // Criar schema
    createSchema();
    
    // Seed inicial
    seedDatabase();
    
    console.log('✅ Banco inicializado com sucesso');
    return true;
    
  } catch (error) {
    console.error('❌ ERRO CRÍTICO na inicialização do banco:', error);
    process.exit(1);
  }
}

function createSchema() {
  const schema = `
    -- Barbearias
    CREATE TABLE IF NOT EXISTS barbearias (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      nome TEXT NOT NULL,
      cnpj TEXT UNIQUE,
      telefone TEXT,
      email TEXT,
      endereco TEXT,
      cidade TEXT,
      estado TEXT,
      ativo BOOLEAN DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Usuários
    CREATE TABLE IF NOT EXISTS usuarios (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      nome TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      senha_hash TEXT NOT NULL,
      tipo TEXT NOT NULL CHECK(tipo IN ('dono', 'barbeiro', 'atendente')),
      barbearia_id INTEGER NOT NULL,
      comissao_percentual DECIMAL(5,2) DEFAULT 0,
      ativo BOOLEAN DEFAULT 1,
      ultimo_acesso DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (barbearia_id) REFERENCES barbearias(id) ON DELETE CASCADE
    );

    -- Clientes
    CREATE TABLE IF NOT EXISTS clientes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      nome TEXT NOT NULL,
      telefone TEXT,
      email TEXT,
      data_nascimento DATE,
      observacoes TEXT,
      barbearia_id INTEGER NOT NULL,
      ativo BOOLEAN DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (barbearia_id) REFERENCES barbearias(id) ON DELETE CASCADE
    );

    -- Serviços
    CREATE TABLE IF NOT EXISTS servicos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      nome TEXT NOT NULL,
      descricao TEXT,
      preco DECIMAL(10,2) NOT NULL CHECK(preco >= 0),
      duracao_minutos INTEGER NOT NULL CHECK(duracao_minutos > 0),
      barbearia_id INTEGER NOT NULL,
      ativo BOOLEAN DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (barbearia_id) REFERENCES barbearias(id) ON DELETE CASCADE
    );

    -- Produtos
    CREATE TABLE IF NOT EXISTS produtos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      nome TEXT NOT NULL,
      categoria TEXT,
      preco_venda DECIMAL(10,2) CHECK(preco_venda >= 0),
      barbearia_id INTEGER NOT NULL,
      ativo BOOLEAN DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (barbearia_id) REFERENCES barbearias(id) ON DELETE CASCADE
    );

    -- Estoque
    CREATE TABLE IF NOT EXISTS estoque (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      produto_id INTEGER NOT NULL,
      quantidade INTEGER DEFAULT 0 CHECK(quantidade >= 0),
      barbearia_id INTEGER NOT NULL,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (produto_id) REFERENCES produtos(id) ON DELETE CASCADE,
      FOREIGN KEY (barbearia_id) REFERENCES barbearias(id) ON DELETE CASCADE,
      UNIQUE(produto_id, barbearia_id)
    );

    -- Índices para performance
    CREATE INDEX IF NOT EXISTS idx_usuarios_email ON usuarios(email);
    CREATE INDEX IF NOT EXISTS idx_usuarios_barbearia ON usuarios(barbearia_id);
    CREATE INDEX IF NOT EXISTS idx_clientes_barbearia ON clientes(barbearia_id);
    CREATE INDEX IF NOT EXISTS idx_clientes_telefone ON clientes(telefone);
    CREATE INDEX IF NOT EXISTS idx_servicos_barbearia ON servicos(barbearia_id);
    CREATE INDEX IF NOT EXISTS idx_produtos_barbearia ON produtos(barbearia_id);
    CREATE INDEX IF NOT EXISTS idx_estoque_produto ON estoque(produto_id);
  `;

  db.exec(schema);
  console.log('✓ Schema criado/verificado');
}

function seedDatabase() {
  try {
    // Verificar se já existe barbearia
    const barbeariaExiste = db.prepare('SELECT id FROM barbearias LIMIT 1').get();
    
    if (!barbeariaExiste) {
      // Inserir barbearia
      const insertBarbearia = db.prepare(`
        INSERT INTO barbearias (nome, cnpj, telefone, email, endereco, cidade, estado)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      
      insertBarbearia.run(
        'Barbearia Elite Centro',
        '12.345.678/0001-90',
        '(34) 99999-8888',
        'contato@barbeariax.com',
        'Rua Principal, 123',
        'Uberlândia',
        'MG'
      );
      console.log('✓ Barbearia criada');
    }

    const barbearia = db.prepare('SELECT id FROM barbearias LIMIT 1').get();
    const barbeariaId = barbearia.id;

    // Criar usuários
    const senhaHash = bcrypt.hashSync('123456', 10);
    
    const usuarios = [
      { email: 'marlon@barbeariax.com', nome: 'Marlon Aguiar', tipo: 'dono', comissao: 0 },
      { email: 'carlos@barbeariax.com', nome: 'Carlos Silva', tipo: 'barbeiro', comissao: 30.00 },
      { email: 'ricardo@barbeariax.com', nome: 'Ricardo Santos', tipo: 'barbeiro', comissao: 25.00 }
    ];

    const insertUsuario = db.prepare(`
      INSERT OR REPLACE INTO usuarios (nome, email, senha_hash, tipo, barbearia_id, comissao_percentual, ativo)
      VALUES (?, ?, ?, ?, ?, ?, 1)
    `);

    const updateSenha = db.prepare('UPDATE usuarios SET senha_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE email = ?');

    usuarios.forEach(u => {
      const existe = db.prepare('SELECT id FROM usuarios WHERE email = ?').get(u.email);
      if (!existe) {
        insertUsuario.run(u.nome, u.email, senhaHash, u.tipo, barbeariaId, u.comissao);
        console.log(`✓ Usuário criado: ${u.email}`);
      } else {
        updateSenha.run(senhaHash, u.email);
        console.log(`✓ Senha resetada: ${u.email}`);
      }
    });

    // Criar serviços
    const servicosExistem = db.prepare('SELECT COUNT(*) as count FROM servicos WHERE barbearia_id = ?').get(barbeariaId);
    
    if (servicosExistem.count === 0) {
      const servicos = [
        ['Corte Simples', 'Corte tradicional masculino', 25.00, 30],
        ['Corte + Barba', 'Corte completo com barba desenhada', 45.00, 45],
        ['Barba Completa', 'Barba desenhada e acabamento', 30.00, 30],
        ['Corte Navalhado', 'Corte com navalha e acabamento premium', 40.00, 45],
        ['Platinado', 'Descoloração completa', 180.00, 120],
        ['Luzes', 'Mechas e luzes', 120.00, 90],
        ['Sobrancelha', 'Design de sobrancelhas', 15.00, 15],
        ['Relaxamento', 'Tratamento capilar', 80.00, 60],
        ['Hidratação', 'Hidratação profunda', 50.00, 45],
        ['Pezinho', 'Acabamento de pezinho', 20.00, 20]
      ];

      const insertServico = db.prepare(`
        INSERT INTO servicos (nome, descricao, preco, duracao_minutos, barbearia_id, ativo)
        VALUES (?, ?, ?, ?, ?, 1)
      `);

      servicos.forEach(s => insertServico.run(...s, barbeariaId));
      console.log(`✓ ${servicos.length} serviços criados`);
    }

  } catch (error) {
    console.error('⚠️  Erro no seed (não-crítico):', error.message);
  }
}

// ==================== UTILS ====================
function validateEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function sanitizeInput(input) {
  if (typeof input !== 'string') return input;
  return input.trim().substring(0, 1000); // Limitar tamanho
}

function createResponse(success, data = null, error = null) {
  return { success, ...(data && { data }), ...(error && { error }) };
}

// ==================== AUTH MIDDLEWARE ====================
function authenticate(req, res, next) {
  try {
    const authHeader = req.headers.authorization;
    
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json(createResponse(false, null, 'Token não fornecido'));
    }

    const token = authHeader.substring(7);
    
    const decoded = jwt.verify(token, CONFIG.jwtSecret);
    
    req.user = decoded;
    next();
    
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json(createResponse(false, null, 'Token expirado. Faça login novamente.'));
    }
    return res.status(401).json(createResponse(false, null, 'Token inválido'));
  }
}

// ==================== ROTAS PÚBLICAS ====================

// Health check
app.get('/health', (req, res) => {
  res.json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    environment: CONFIG.env
  });
});

// Login
app.post('/api/auth/login', loginLimiter, async (req, res) => {
  try {
    const { email, senha } = req.body;

    // Validação de entrada
    if (!email || !senha) {
      return res.status(400).json(createResponse(false, null, 'Email e senha são obrigatórios'));
    }

    if (!validateEmail(email)) {
      return res.status(400).json(createResponse(false, null, 'Email inválido'));
    }

    const emailSanitizado = sanitizeInput(email.toLowerCase());

    // Buscar usuário
    const usuario = db.prepare(`
      SELECT * FROM usuarios 
      WHERE LOWER(email) = ? AND ativo = 1
    `).get(emailSanitizado);

    if (!usuario) {
      return res.status(401).json(createResponse(false, null, 'Credenciais inválidas'));
    }

    // Verificar senha
    const senhaValida = await bcrypt.compare(senha, usuario.senha_hash);

    if (!senhaValida) {
      return res.status(401).json(createResponse(false, null, 'Credenciais inválidas'));
    }

    // Gerar token
    const token = jwt.sign(
      {
        id: usuario.id,
        email: usuario.email,
        tipo: usuario.tipo,
        barbearia_id: usuario.barbearia_id
      },
      CONFIG.jwtSecret,
      { expiresIn: CONFIG.jwtExpires }
    );

    // Atualizar último acesso
    db.prepare('UPDATE usuarios SET ultimo_acesso = CURRENT_TIMESTAMP WHERE id = ?')
      .run(usuario.id);

    // Retornar sucesso
    res.json(createResponse(true, {
      token,
      usuario: {
        id: usuario.id,
        nome: usuario.nome,
        email: usuario.email,
        tipo: usuario.tipo,
        barbearia_id: usuario.barbearia_id
      }
    }));

  } catch (error) {
    console.error('Erro no login:', error);
    res.status(500).json(createResponse(false, null, 'Erro ao processar login. Tente novamente.'));
  }
});

// ==================== ROTAS PROTEGIDAS ====================

// Dashboard stats
app.get('/api/dashboard', authenticate, (req, res) => {
  try {
    const stats = db.prepare(`
      SELECT 
        (SELECT COUNT(*) FROM clientes WHERE barbearia_id = ? AND ativo = 1) as total_clientes,
        (SELECT COUNT(*) FROM produtos WHERE barbearia_id = ? AND ativo = 1) as total_produtos,
        (SELECT COUNT(*) FROM servicos WHERE barbearia_id = ? AND ativo = 1) as total_servicos,
        (SELECT COALESCE(SUM(quantidade), 0) FROM estoque WHERE barbearia_id = ?) as total_estoque
    `).get(
      req.user.barbearia_id,
      req.user.barbearia_id,
      req.user.barbearia_id,
      req.user.barbearia_id
    );

    res.json(createResponse(true, stats));

  } catch (error) {
    console.error('Erro no dashboard:', error);
    res.status(500).json(createResponse(false, null, 'Erro ao carregar dashboard'));
  }
});

// Listar clientes
app.get('/api/clientes', authenticate, (req, res) => {
  try {
    const clientes = db.prepare(`
      SELECT id, nome, telefone, email, data_nascimento, observacoes, created_at
      FROM clientes 
      WHERE barbearia_id = ? AND ativo = 1
      ORDER BY nome ASC
    `).all(req.user.barbearia_id);

    res.json(createResponse(true, { clientes, total: clientes.length }));

  } catch (error) {
    console.error('Erro ao listar clientes:', error);
    res.status(500).json(createResponse(false, null, 'Erro ao carregar clientes'));
  }
});

// Criar cliente
app.post('/api/clientes', authenticate, (req, res) => {
  try {
    const { nome, telefone, email, data_nascimento, observacoes } = req.body;

    if (!nome || nome.trim().length < 3) {
      return res.status(400).json(createResponse(false, null, 'Nome deve ter pelo menos 3 caracteres'));
    }

    if (email && !validateEmail(email)) {
      return res.status(400).json(createResponse(false, null, 'Email inválido'));
    }

    const result = db.prepare(`
      INSERT INTO clientes (nome, telefone, email, data_nascimento, observacoes, barbearia_id, ativo)
      VALUES (?, ?, ?, ?, ?, ?, 1)
    `).run(
      sanitizeInput(nome),
      telefone ? sanitizeInput(telefone) : null,
      email ? sanitizeInput(email.toLowerCase()) : null,
      data_nascimento || null,
      observacoes ? sanitizeInput(observacoes) : null,
      req.user.barbearia_id
    );

    res.status(201).json(createResponse(true, { id: result.lastInsertRowid }));

  } catch (error) {
    console.error('Erro ao criar cliente:', error);
    res.status(500).json(createResponse(false, null, 'Erro ao criar cliente'));
  }
});

// Listar serviços
app.get('/api/servicos', authenticate, (req, res) => {
  try {
    const servicos = db.prepare(`
      SELECT id, nome, descricao, preco, duracao_minutos, created_at
      FROM servicos 
      WHERE barbearia_id = ? AND ativo = 1
      ORDER BY preco DESC
    `).all(req.user.barbearia_id);

    res.json(createResponse(true, { servicos, total: servicos.length }));

  } catch (error) {
    console.error('Erro ao listar serviços:', error);
    res.status(500).json(createResponse(false, null, 'Erro ao carregar serviços'));
  }
});

// Listar produtos
app.get('/api/produtos', authenticate, (req, res) => {
  try {
    const produtos = db.prepare(`
      SELECT 
        p.id, 
        p.nome, 
        p.categoria, 
        p.preco_venda,
        COALESCE(e.quantidade, 0) as estoque_atual,
        p.created_at
      FROM produtos p
      LEFT JOIN estoque e ON p.id = e.produto_id AND e.barbearia_id = p.barbearia_id
      WHERE p.barbearia_id = ? AND p.ativo = 1
      ORDER BY p.nome ASC
    `).all(req.user.barbearia_id);

    res.json(createResponse(true, { produtos, total: produtos.length }));

  } catch (error) {
    console.error('Erro ao listar produtos:', error);
    res.status(500).json(createResponse(false, null, 'Erro ao carregar produtos'));
  }
});

// ==================== ROTAS DE PÁGINAS ====================

app.get('/', (req, res) => {
  res.redirect('/app');
});

app.get('/app', (req, res) => {
  const htmlPath = path.join(__dirname, 'public', 'app', 'index.html');
  if (fs.existsSync(htmlPath)) {
    res.sendFile(htmlPath);
  } else {
    res.status(404).send('Página não encontrada. Execute: cp -r /home/claude/barbeariax-v3/public .');
  }
});

app.get('/cliente', (req, res) => {
  const htmlPath = path.join(__dirname, 'public', 'cliente', 'index.html');
  if (fs.existsSync(htmlPath)) {
    res.sendFile(htmlPath);
  } else {
    res.status(404).send('Página não encontrada');
  }
});

// 404 handler
app.use((req, res) => {
  res.status(404).json(createResponse(false, null, 'Rota não encontrada'));
});

// Error handler global
app.use((err, req, res, next) => {
  console.error('Erro não tratado:', err);
  res.status(500).json(createResponse(false, null, 'Erro interno do servidor'));
});

// ==================== INICIALIZAÇÃO ====================

// Inicializar banco
initializeDatabase();

// Iniciar servidor
const server = app.listen(CONFIG.port, () => {
  console.log('');
  console.log('═══════════════════════════════════════════════════════════');
  console.log('  🚀 BARBEARIAX ELITE v4.0 - SISTEMA ENTERPRISE');
  console.log('═══════════════════════════════════════════════════════════');
  console.log('');
  console.log(`  🌐 Servidor:     http://localhost:${CONFIG.port}`);
  console.log(`  📊 Painel Admin: http://localhost:${CONFIG.port}/app`);
  console.log(`  👤 Área Cliente: http://localhost:${CONFIG.port}/cliente`);
  console.log(`  💚 Health Check: http://localhost:${CONFIG.port}/health`);
  console.log('');
  console.log('  🔐 CREDENCIAIS DE ACESSO:');
  console.log('     Email: marlon@barbeariax.com');
  console.log('     Senha: 123456');
  console.log('');
  console.log(`  ⚙️  Ambiente:     ${CONFIG.env}`);
  console.log(`  📁 Database:     ${CONFIG.dbPath}`);
  console.log('');
  console.log('═══════════════════════════════════════════════════════════');
  console.log('');
});

// Graceful shutdown
process.on('SIGTERM', () => {
  console.log('⏹️  SIGTERM recebido. Encerrando gracefully...');
  server.close(() => {
    console.log('✓ HTTP server fechado');
    if (db) {
      db.close();
      console.log('✓ Database conexão fechada');
    }
    process.exit(0);
  });
});

process.on('SIGINT', () => {
  console.log('\n⏹️  SIGINT recebido. Encerrando...');
  server.close(() => {
    if (db) db.close();
    process.exit(0);
  });
});

// Uncaught exception handler
process.on('uncaughtException', (err) => {
  console.error('❌ UNCAUGHT EXCEPTION:', err);
  if (db) db.close();
  process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('❌ UNHANDLED REJECTION:', reason);
});
