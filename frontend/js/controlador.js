import { InventarioService } from './servicio.js?v=11';

const service = new InventarioService();
const TOTAL_POSICIONES = 266;

const ROLES = {
    admin: 'Administrador',
    coordinador: 'Coordinador logístico',
    operador: 'Operador',
    consulta: 'Consulta'
};
const CATEGORIAS_PRODUCTO = {
    producto_terminado: 'Producto terminado',
    materia_prima: 'Materia prima',
    producto_rechazado: 'Producto rechazado',
    otros: 'Otros'
};

let usuarioActual = null;
let rolesDisponibles = [];
let permisosDisponibles = [];

// Todo texto que venga de la base se escapa antes de insertarlo como HTML (evita XSS).
function esc(valor) {
    return String(valor ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

let currentPage = 1;
const pageSize = 15;
let modalRegistro;
let modalProductos;
let modalImportacion;
let modalConfirmarEliminacion;
let registroPendienteEliminar = null;
let importacionActual = null;
let ultimaImportacionFallidos = [];
let timerCambioEstadoLote = null;

document.addEventListener("DOMContentLoaded", async () => {
    modalRegistro = new bootstrap.Modal(document.getElementById('modalRegistro'));
    modalProductos = new bootstrap.Modal(document.getElementById('modalProductosPosicion'));
    modalImportacion = new bootstrap.Modal(document.getElementById('modalImportacion'));
    modalConfirmarEliminacion = new bootstrap.Modal(document.getElementById('modalConfirmarEliminacion'));

    listeners();
    await iniciarAutenticacion();
});

function listeners() {
    document.getElementById('authForm').addEventListener('submit', autenticar);
    document.getElementById('btnLogout').addEventListener('click', cerrarSesion);
    document.getElementById('createUserForm').addEventListener('submit', crearUsuario);
    document.getElementById('customRoleForm').addEventListener('submit', guardarRol);
    document.getElementById('cancelRoleEdit').addEventListener('click', resetFormRol);
    document.getElementById('createProductForm').addEventListener('submit', crearProducto);
    document.getElementById('cancelProductEdit').addEventListener('click', resetProductForm);
    document.getElementById('createPresentationForm').addEventListener('submit', crearPresentacion);
    document.getElementById('userList').addEventListener('click', accionUsuario);
    document.getElementById('customRoleList').addEventListener('click', accionRol);
    document.getElementById('productCatalogList').addEventListener('click', accionProductoCatalogo);
    document.getElementById('modalUsuarios').addEventListener('show.bs.modal', cargarPanelAdministracion);
    document.getElementById('confirmDeleteCheck').addEventListener('change', event => {
        document.getElementById('btnConfirmarEliminar').disabled = !event.currentTarget.checked;
    });
    document.getElementById('btnConfirmarEliminar').addEventListener('click', confirmarEliminarRegistro);
    document.getElementById('modalConfirmarEliminacion').addEventListener('hidden.bs.modal', limpiarConfirmacionEliminacion);

    ['searchInput', 'filterProduct', 'filterCategoria', 'filterPres', 'filterMvto'].forEach(id => {
        document.getElementById(id).addEventListener('change', () => { currentPage = 1; renderTabla(); });
        document.getElementById(id).addEventListener('input', () => { currentPage = 1; renderTabla(); });
    });

    document.getElementById('excelFileInput').addEventListener('change', leerExcel);
    document.getElementById('btnDetenerImportacion').addEventListener('click', detenerImportacion);
    document.getElementById('btnDescargarFallidos').addEventListener('click', descargarFallidosImportacion);
    document.getElementById('backupFileInput').addEventListener('change', importarBackupJSON);
    document.getElementById('inventoryForm').addEventListener('submit', guardarRegistro);
    document.getElementById('formMvto').addEventListener('change', actualizarCamposTraslado);
    document.getElementById('formCategoriaProducto').addEventListener('change', () => actualizarProductosPorCategoria(false));
    document.getElementById('btnExportarExcel').addEventListener('click', exportarExcel);
    document.getElementById('btnExportarCSV').addEventListener('click', exportarCSV);
    document.getElementById('btnBackupJson').addEventListener('click', exportarBackupJSON);
    document.getElementById('btnBorrarTodo').addEventListener('click', borrarTodo);
    document.getElementById('btnNuevoRegistro').addEventListener('click', prepararNuevoRegistro);
    ['ProductoTerminado', 'MateriaPrima', 'ProductoRechazado', 'Otros'].forEach(sufijo => {
        document.getElementById(`stockSearch${sufijo}`).addEventListener('input', renderStockConsolidado);
        document.getElementById(`stockTable${sufijo}`).addEventListener('click', guardarEstadoLote);
    });
    document.getElementById('stockTableProductoTerminado').addEventListener('click', guardarEstadoLote);
    document.getElementById('stockTableMateriaPrima').addEventListener('click', guardarEstadoLote);

    document.getElementById('tab-stock-terminado-tab').addEventListener('click', () => renderStockConsolidado());
    document.getElementById('tab-stock-materias-primas-tab').addEventListener('click', () => renderStockConsolidado());
    document.getElementById('tab-stock-rechazados-tab').addEventListener('click', () => renderStockConsolidado());
    document.getElementById('tab-stock-otros-tab').addEventListener('click', () => renderStockConsolidado());
    document.getElementById('tab-posiciones-tab').addEventListener('click', () => renderMapaPosiciones());
    document.getElementById('contenidoProductosPosicion').addEventListener('submit', guardarAlertaPeligroPosicion);
    document.getElementById('contenidoProductosPosicion').addEventListener('change', event => {
        if (event.target.id === 'posicionPeligrosa') {
            const titulo = document.getElementById('tituloPeligroPosicion');
            titulo.required = event.target.checked;
            titulo.disabled = !event.target.checked;
        }
    });
}

async function iniciarAutenticacion() {
    try {
        const status = await service.authStatus();
        if (status.user) {
            mostrarAplicacion(status.user);
            await cargarAplicacion();
            return;
        }
        configurarFormularioAcceso(status.setupRequired);
    } catch (error) {
        mostrarErrorAcceso(`No se pudo conectar con Khemik: ${error.message}`);
    }
}

function configurarFormularioAcceso(configuracionInicial) {
    const password = document.getElementById('authPassword');
    document.getElementById('authTitle').textContent = configuracionInicial
        ? 'Crear administrador'
        : 'Iniciar sesión';
    document.getElementById('authSubtitle').textContent = configuracionInicial
        ? 'Configura la primera cuenta administradora'
        : 'Ingresa para continuar';
    document.getElementById('authSubmit').textContent = configuracionInicial
        ? 'Crear administrador'
        : 'Ingresar';
    document.getElementById('passwordHelp').classList.toggle('d-none', !configuracionInicial);
    password.autocomplete = configuracionInicial ? 'new-password' : 'current-password';
    document.getElementById('authForm').dataset.setup = String(configuracionInicial);
    document.getElementById('authScreen').classList.remove('d-none');
}

function mostrarAplicacion(user) {
    usuarioActual = user;
    document.getElementById('authScreen').classList.add('d-none');
    const permisos = Array.isArray(user.permissions) ? user.permissions : [];
    document.getElementById('currentUser').textContent =
        `${user.username} · ${user.roleName || ROLES[user.role] || user.role}`;
    document.getElementById('btnUsuarios').classList.toggle(
        'd-none',
        !['gestionar_usuarios', 'gestionar_catalogos', 'ver_auditoria'].some(permiso => permisos.includes(permiso))
    );
    document.getElementById('noInventoryNotice').classList.toggle('d-none', permisos.includes('ver_inventario'));
    document.body.dataset.permisos = permisos.join(' ');
    document.body.dataset.rol = user.role;
    actualizarOpcionesRolUsuario();
}

function actualizarOpcionesRolUsuario() {
    const select = document.getElementById('newRole');
    if (!select) return;
    const esAdmin = usuarioActual?.role === 'admin';
    const roles = esAdmin && rolesDisponibles.length
        ? rolesDisponibles
        : Object.entries(ROLES)
            .filter(([codigo]) => esAdmin || ['operador', 'consulta'].includes(codigo))
            .map(([codigo, nombre]) => ({ codigo, nombre }));
    const prioridad = { operador: 0, consulta: 1, coordinador: 2, admin: 3 };
    const ordenados = [...roles].sort((a, b) =>
        (prioridad[a.codigo] ?? 4) - (prioridad[b.codigo] ?? 4) || a.nombre.localeCompare(b.nombre)
    );
    select.replaceChildren(...ordenados.map(rol => new Option(rol.nombre, rol.codigo)));
    if (ordenados.some(rol => rol.codigo === 'operador')) select.value = 'operador';
}

function mostrarErrorAcceso(message) {
    configurarFormularioAcceso(false);
    const error = document.getElementById('authError');
    error.textContent = message;
    error.classList.remove('d-none');
}

async function autenticar(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const button = document.getElementById('authSubmit');
    const error = document.getElementById('authError');
    const username = document.getElementById('authUsername').value;
    const password = document.getElementById('authPassword').value;
    const setup = form.dataset.setup === 'true';
    error.classList.add('d-none');
    button.disabled = true;
    try {
        await service.iniciarSesion(username, password, setup);
        window.location.reload();
    } catch (err) {
        error.textContent = err.message;
        error.classList.remove('d-none');
    } finally {
        button.disabled = false;
    }
}

async function cerrarSesion() {
    try {
        await service.cerrarSesion();
        window.location.reload();
    } catch (error) {
        alert(`No se pudo cerrar la sesión: ${error.message}`);
    }
}

async function cargarUsuarios() {
    const list = document.getElementById('userList');
    list.replaceChildren();
    try {
        const users = await service.listarUsuarios();
        users.forEach(user => {
            const item = document.createElement('li');
            item.className = 'list-group-item d-flex justify-content-between align-items-center gap-2';
            const esAdmin = usuarioActual?.role === 'admin';
            const cuentaProtegida = ['admin', 'coordinador'].includes(user.role);
            const opcionesRol = esAdmin
                ? `<select class="form-select form-select-sm" data-nuevo-rol="${esc(user.username)}">
                    ${rolesDisponibles.map(rol => `<option value="${esc(rol.codigo)}" ${rol.codigo === user.role ? 'selected' : ''}>${esc(rol.nombre)}</option>`).join('')}
                   </select>
                   <button class="btn btn-sm btn-outline-primary" data-accion="rol" data-username="${esc(user.username)}">Rol</button>`
                : '';
            const botonesCuenta = esAdmin || !cuentaProtegida
                ? `<button class="btn btn-sm btn-outline-${user.activo ? 'danger' : 'success'}" data-accion="activo"
                       data-username="${esc(user.username)}" data-valor="${user.activo ? '0' : '1'}">
                       ${user.activo ? 'Desactivar' : 'Activar'}
                   </button>
                   <button class="btn btn-sm btn-outline-secondary" data-accion="password" data-username="${esc(user.username)}">
                       Clave
                   </button>`
                : '';
            item.innerHTML = `
                <span class="${user.activo ? '' : 'text-decoration-line-through text-muted'}">${esc(user.username)}</span>
                <span class="d-flex gap-1 align-items-center">
                    <span class="badge bg-secondary">${esc(user.roleName || ROLES[user.role] || user.role)}</span>
                    ${opcionesRol}
                    ${botonesCuenta}
                </span>`;
            list.appendChild(item);
        });
    } catch (error) {
        document.getElementById('userError').textContent = error.message;
        document.getElementById('userError').classList.remove('d-none');
    }
}

async function cargarPanelAdministracion() {
    const permisos = new Set(usuarioActual?.permissions || []);
    const tareas = [];
    if (permisos.has('gestionar_usuarios')) tareas.push(cargarUsuarios());
    else document.getElementById('userList').replaceChildren();
    if (permisos.has('gestionar_catalogos')) tareas.push(cargarCatalogoAdministracion());
    if (usuarioActual?.role === 'admin') tareas.push(cargarRoles());
    await Promise.all(tareas);
}

async function crearUsuario(event) {
    event.preventDefault();
    const error = document.getElementById('userError');
    error.classList.add('d-none');
    try {
        await service.crearUsuario(
            document.getElementById('newUsername').value,
            document.getElementById('newPassword').value,
            document.getElementById('newRole').value
        );
        event.target.reset();
        await cargarUsuarios();
    } catch (err) {
        error.textContent = err.message;
        error.classList.remove('d-none');
    }
}

async function accionUsuario(event) {
    const boton = event.target.closest('button[data-accion]');
    if (!boton) return;
    const { accion, username, valor } = boton.dataset;
    try {
        if (accion === 'activo') {
            await service.actualizarUsuario(username, { activo: valor === '1' });
        } else if (accion === 'rol') {
            const role = document.querySelector(`[data-nuevo-rol="${CSS.escape(username)}"]`).value;
            await service.actualizarUsuario(username, { role });
        } else {
            const password = prompt(`Nueva contraseña para ${username} (mínimo 8 caracteres):`);
            if (!password) return;
            await service.actualizarUsuario(username, { password });
            alert('Contraseña actualizada. Las sesiones abiertas de ese usuario se cerraron.');
        }
        await cargarUsuarios();
    } catch (err) {
        alert(err.message);
    }
}

async function cargarRoles() {
    const error = document.getElementById('roleError');
    error.classList.add('d-none');
    try {
        const resultado = await service.listarRoles();
        rolesDisponibles = resultado.roles;
        permisosDisponibles = resultado.permisos;
        actualizarOpcionesRolUsuario();
        renderOpcionesPermisosRol();
        renderRolesPersonalizados();
        if (document.getElementById('userList').children.length) await cargarUsuarios();
    } catch (err) {
        error.textContent = err.message;
        error.classList.remove('d-none');
    }
}

function renderOpcionesPermisosRol(seleccionados = []) {
    const contenedor = document.getElementById('rolePermissionOptions');
    contenedor.replaceChildren(...permisosDisponibles.map(permiso => {
        const columna = document.createElement('div');
        columna.className = 'col-12';
        const etiqueta = document.createElement('label');
        etiqueta.className = 'form-check border rounded p-2 ps-5';
        const input = document.createElement('input');
        input.className = 'form-check-input';
        input.type = 'checkbox';
        input.name = 'rolePermission';
        input.value = permiso.codigo;
        input.checked = seleccionados.includes(permiso.codigo);
        const texto = document.createElement('span');
        texto.className = 'form-check-label';
        texto.textContent = permiso.nombre;
        etiqueta.append(input, texto);
        columna.append(etiqueta);
        return columna;
    }));
}

function renderRolesPersonalizados() {
    const lista = document.getElementById('customRoleList');
    lista.replaceChildren(...rolesDisponibles.filter(rol => !rol.sistema).map(rol => {
        const item = document.createElement('li');
        item.className = 'list-group-item d-flex justify-content-between align-items-start gap-2 px-0';
        const permisos = rol.permisos
            .map(codigo => permisosDisponibles.find(permiso => permiso.codigo === codigo)?.nombre || codigo)
            .join(', ');
        item.innerHTML = `
            <span><strong>${esc(rol.nombre)}</strong><small class="d-block text-muted">${esc(permisos)}</small></span>
            <span class="d-flex gap-1">
                <button class="btn btn-sm btn-outline-primary" data-role-action="edit" data-role-code="${esc(rol.codigo)}">Editar</button>
                <button class="btn btn-sm btn-outline-danger" data-role-action="delete" data-role-code="${esc(rol.codigo)}">Eliminar</button>
            </span>`;
        return item;
    }));
}

async function guardarRol(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const error = document.getElementById('roleError');
    const code = document.getElementById('customRoleCode').value;
    const nombre = document.getElementById('customRoleName').value;
    const permisos = [...form.querySelectorAll('input[name="rolePermission"]:checked')].map(input => input.value);
    error.classList.add('d-none');
    try {
        if (code) await service.actualizarRol(code, nombre, permisos);
        else await service.crearRol(nombre, permisos);
        resetFormRol();
        await cargarRoles();
    } catch (err) {
        error.textContent = err.message;
        error.classList.remove('d-none');
    }
}

function resetFormRol() {
    document.getElementById('customRoleForm').reset();
    document.getElementById('customRoleCode').value = '';
    document.getElementById('saveRoleButton').textContent = 'Crear rol';
    document.getElementById('cancelRoleEdit').classList.add('d-none');
    renderOpcionesPermisosRol();
}

async function accionRol(event) {
    const boton = event.target.closest('button[data-role-action]');
    if (!boton) return;
    const rol = rolesDisponibles.find(item => item.codigo === boton.dataset.roleCode);
    if (!rol) return;
    if (boton.dataset.roleAction === 'edit') {
        document.getElementById('customRoleCode').value = rol.codigo;
        document.getElementById('customRoleName').value = rol.nombre;
        document.getElementById('saveRoleButton').textContent = 'Guardar cambios';
        document.getElementById('cancelRoleEdit').classList.remove('d-none');
        renderOpcionesPermisosRol(rol.permisos);
        return;
    }
    if (!confirm(`¿Eliminar el rol "${rol.nombre}"? No se puede eliminar si está asignado a usuarios.`)) return;
    try {
        await service.eliminarRol(rol.codigo);
        await cargarRoles();
        await cargarUsuarios();
    } catch (err) {
        alert(err.message);
    }
}

async function crearProducto(event) {
    event.preventDefault();
    try {
        const form = event.target;
        const id = form.dataset.productId;
        const cambios = {
            nombre: document.getElementById('newProductName').value,
            categoria: document.getElementById('newProductCategory').value
        };
        if (id) await service.actualizarProducto(id, cambios);
        else await service.crearProducto(cambios.nombre, cambios.categoria);
        if (usuarioActual?.permissions?.includes('ver_inventario')) await service.cargarDatos();
        resetProductForm();
        poblarCatalogos();
        renderProductosCatalogo();
        if (usuarioActual?.permissions?.includes('ver_inventario')) actualizarEstadoGeneral();
        alert(id ? 'Producto actualizado.' : 'Producto agregado al catálogo.');
    } catch (err) {
        alert(err.message);
    }
}

function resetProductForm() {
    const form = document.getElementById('createProductForm');
    form.reset();
    delete form.dataset.productId;
    document.getElementById('saveProductButton').textContent = 'Agregar producto';
    document.getElementById('cancelProductEditContainer').classList.add('d-none');
}

async function cargarCatalogoAdministracion() {
    try {
        await service.cargarCatalogos();
        poblarCatalogos();
        renderProductosCatalogo();
    } catch (error) {
        alert(`No se pudo cargar el catálogo de productos: ${error.message}`);
    }
}

function renderProductosCatalogo() {
    const list = document.getElementById('productCatalogList');
    list.replaceChildren();
    service.catalogos.productos.forEach(producto => {
        const item = document.createElement('li');
        item.className = 'list-group-item d-flex justify-content-between align-items-center gap-2 px-0';
        const categoria = CATEGORIAS_PRODUCTO[producto.categoria] || 'Sin categoría';
        item.innerHTML = `
            <span class="${producto.activo ? '' : 'text-muted text-decoration-line-through'}">
                <strong>${esc(producto.nombre)}</strong>
                <small class="d-block">${categoria} · ${producto.activo ? 'Activo' : 'Inactivo'}</small>
            </span>
            <span class="d-flex gap-1">
                <button class="btn btn-sm btn-outline-primary" data-product-action="edit" data-product-id="${producto.id}">Editar</button>
                <button class="btn btn-sm btn-outline-${producto.activo ? 'danger' : 'success'}"
                    data-product-action="${producto.activo ? 'delete' : 'restore'}" data-product-id="${producto.id}">
                    ${producto.activo ? 'Borrar' : 'Reactivar'}
                </button>
            </span>`;
        list.appendChild(item);
    });
}

async function accionProductoCatalogo(event) {
    const boton = event.target.closest('button[data-product-action]');
    if (!boton) return;
    const producto = service.catalogos.productos.find(item => item.id === Number(boton.dataset.productId));
    if (!producto) return;
    try {
        if (boton.dataset.productAction === 'edit') {
            const form = document.getElementById('createProductForm');
            form.dataset.productId = producto.id;
            document.getElementById('newProductName').value = producto.nombre;
            document.getElementById('newProductCategory').value = producto.categoria;
            document.getElementById('saveProductButton').textContent = 'Guardar cambios';
            document.getElementById('cancelProductEditContainer').classList.remove('d-none');
            document.getElementById('newProductName').focus();
            return;
        }
        if (boton.dataset.productAction === 'delete') {
            if (!confirm(`¿Borrar ${producto.nombre} del catálogo? Se conservará su historial y podrás reactivarlo.`)) return;
            await service.eliminarProducto(producto.id);
        } else {
            await service.actualizarProducto(producto.id, { activo: true });
        }
        if (usuarioActual?.permissions?.includes('ver_inventario')) await service.cargarDatos();
        poblarCatalogos();
        renderProductosCatalogo();
        if (usuarioActual?.permissions?.includes('ver_inventario')) actualizarEstadoGeneral();
    } catch (error) {
        alert(error.message);
    }
}

async function crearPresentacion(event) {
    event.preventDefault();
    try {
        await service.crearPresentacion(document.getElementById('newPresentationName').value);
        event.target.reset();
        poblarCatalogos();
        alert('Presentación agregada al catálogo.');
    } catch (err) {
        alert(err.message);
    }
}

function llenarSelect(id, nombres, opcionVacia = null) {
    const select = document.getElementById(id);
    const actual = select.value;
    select.replaceChildren();
    if (opcionVacia !== null) select.add(new Option(opcionVacia, ''));
    nombres.forEach(nombre => select.add(new Option(nombre, nombre)));
    if ([...select.options].some(o => o.value === actual)) select.value = actual;
}

function poblarCatalogos() {
    const { productos, presentaciones, ubicaciones } = service.catalogos;
    actualizarProductosPorCategoria();
    document.getElementById('listaPresentaciones').replaceChildren(
        ...presentaciones.filter(p => p.activo).map(p => new Option(p.nombre))
    );
    llenarSelect('filterProduct', productos.map(p => p.nombre), 'Todos los Productos');
    llenarSelect('filterPres', presentaciones.map(p => p.nombre), 'Todas Presentaciones');
    const lista = document.getElementById('listaPosiciones');
    lista.replaceChildren(...['SIN UBICAR', ...ubicaciones].map(codigo => new Option(codigo)));
}

function actualizarProductosPorCategoria(preservar = true) {
    const categoria = document.getElementById('formCategoriaProducto').value;
    const productos = service.catalogos.productos
        .filter(producto => producto.activo && producto.categoria === categoria)
        .map(producto => producto.nombre);
    llenarSelect(
        'formProducto',
        productos,
        categoria ? 'Selecciona un producto' : 'Selecciona primero el tipo de producto'
    );
    const select = document.getElementById('formProducto');
    select.disabled = !categoria;
    if (!preservar && select.options.length) select.selectedIndex = 0;
}

async function cargarAplicacion() {
    if (!usuarioActual?.permissions?.includes('ver_inventario')) return;
    if (!usuarioActual?.permissions?.includes('ver_inventario')) return;
    try {
        await Promise.all([service.cargarDatos(), service.cargarCatalogos()]);
        poblarCatalogos();
        actualizarEstadoGeneral();
    } catch (e) {
        alert("Error cargando inventario: " + e.message);
    }
}

function actualizarEstadoGeneral() {
    renderTabla();
    renderEstadisticas();
    renderStockConsolidado();
    renderMapaPosiciones();
    programarCambioAutomaticoEstadoLote();
}

function renderTabla() {
    const filtros = {
        busqueda: document.getElementById('searchInput').value,
        producto: document.getElementById('filterProduct').value,
        categoria: document.getElementById('filterCategoria').value,
        presentacion: document.getElementById('filterPres').value,
        mvto: document.getElementById('filterMvto').value
    };

    const filtrados = service.filtrarMovimientos(filtros);
    const totalPages = Math.ceil(filtrados.length / pageSize) || 1;
    if (currentPage > totalPages) currentPage = totalPages;

    const startIdx = (currentPage - 1) * pageSize;
    const pageData = filtrados.slice(startIdx, startIdx + pageSize);

    const tbody = document.getElementById('tableBody');
    tbody.innerHTML = '';
    document.getElementById('totalRecordsBadge').innerText = `${filtrados.length} registros`;

    if (pageData.length === 0) {
        tbody.innerHTML = `<tr><td colspan="11" class="text-center text-muted py-4">No se encontraron registros.</td></tr>`;
    } else {
        pageData.forEach(item => {
            const tr = document.createElement('tr');
            let badgeClass = item.mvto === 'Ingreso' ? 'bg-success' : (item.mvto === 'Salida' ? 'bg-danger' : 'bg-dark');
            
            tr.innerHTML = `
                <td class="fw-bold text-muted">#${item.id}</td>
                <td class="small">${esc(item.FechaFormateada)}</td>
                <td class="small">${esc(item.RegistroFormateado)}</td>
                <td><span class="badge ${badgeClass} badge-pos">${esc(item.mvto)}</span></td>
                <td><span class="badge bg-light text-dark border fw-bold">${esc(item.posicion)}</span></td>
                <td class="fw-semibold">${esc(item.producto)}</td>
                <td><span class="badge bg-light text-muted border">${esc(item.presentacion)}</span></td>
                <td><code>${esc(item.lote)}</code></td>
                <td class="fw-bold">${item.cantidad}</td>
                <td class="small text-muted" title="${esc(item.creadoPor ? `Registrado por ${item.creadoPor}` : '')}">${esc(item.observaciones || '-')}</td>
                <td class="text-center requiere-movimientos">
                    <button class="btn btn-sm btn-outline-primary me-1 btn-edit" data-id="${item.id}"><i class="fa-solid fa-pen"></i></button>
                    <button class="btn btn-sm btn-outline-danger btn-delete" data-id="${item.id}"><i class="fa-solid fa-trash"></i></button>
                </td>
            `;
            tbody.appendChild(tr);
        });

        document.querySelectorAll('.btn-edit').forEach(b => b.addEventListener('click', (e) => editarRegistro(e.currentTarget.dataset.id)));
        document.querySelectorAll('.btn-delete').forEach(b => b.addEventListener('click', (e) => prepararEliminacionRegistro(e.currentTarget.dataset.id)));
    }

    const sumaPagina = pageData.reduce((acc, i) => acc + i.cantidad, 0);
    document.getElementById('totalCantidadPagina').innerText = sumaPagina;
    const stockFiltrado = obtenerStockFiltrado();
    const totalStockFiltrado = stockFiltrado.reduce((acc, item) => acc + item.cantidad, 0);
    document.getElementById('statTotalMov').innerText = totalStockFiltrado;
    document.getElementById('statTotalMovDetalle').innerText = `${stockFiltrado.length} productos con stock`;

    renderPaginacion(totalPages, filtrados.length);
}

function obtenerStockFiltrado() {
    const search = document.getElementById('searchInput').value.toLowerCase().trim();
    const producto = document.getElementById('filterProduct').value;
    const categoria = document.getElementById('filterCategoria').value;
    const presentacion = document.getElementById('filterPres').value;

    return service.obtenerStockConsolidado().filter(item => {
        const matchSearch = item.lote.toLowerCase().includes(search) ||
            item.posicion.toLowerCase().includes(search) ||
            item.producto.toLowerCase().includes(search);
        const matchProducto = !producto || item.producto === producto;
        const matchCategoria = !categoria || item.categoria === categoria;
        const matchPresentacion = !presentacion || item.presentacion === presentacion;
        return matchSearch && matchProducto && matchCategoria && matchPresentacion;
    });
}

function renderPaginacion(totalPages, totalFiltered) {
    document.getElementById('pageInfo').innerText = `Página ${currentPage} de ${totalPages} (${totalFiltered} registros)`;
    const pagination = document.getElementById('pagination');
    pagination.innerHTML = '';

    const createLi = (text, page, disabled = false, active = false) => {
        const li = document.createElement('li');
        li.className = `page-item ${disabled ? 'disabled' : ''} ${active ? 'active' : ''}`;
        li.innerHTML = `<a class="page-link" href="#">${text}</a>`;
        if (!disabled && !active) li.addEventListener('click', (e) => { e.preventDefault(); currentPage = page; renderTabla(); });
        return li;
    };

    pagination.appendChild(createLi('«', currentPage - 1, currentPage === 1));
    let start = Math.max(1, currentPage - 2);
    let end = Math.min(totalPages, start + 4);
    for (let i = start; i <= end; i++) {
        pagination.appendChild(createLi(i, i, false, i === currentPage));
    }
    pagination.appendChild(createLi('»', currentPage + 1, currentPage === totalPages));
}

function renderEstadisticas() {
    const stock = service.obtenerEstadisticasStock();
    const mapPos = service.obtenerMapaPosiciones();
    const posOcupadas = Object.values(mapPos).filter(p => p.cantidad > 0).length;

    const detallePresentaciones = resumen => Object.entries(resumen.presentaciones)
        .map(([presentacion, cantidad]) => `${presentacion}: ${cantidad}`).join(' · ');
    document.getElementById('statAluminio').innerText = `${stock.aluminio.total} un.`;
    document.getElementById('statAluminioDetalle').innerText = detallePresentaciones(stock.aluminio);
    document.getElementById('statMagnesio').innerText = `${stock.magnesio.total} un.`;
    document.getElementById('statMagnesioDetalle').innerText = detallePresentaciones(stock.magnesio);
    document.getElementById('statVacunas').innerText = `${stock.vacunas} un.`;
    document.getElementById('statTerminado').innerText = `${stock.terminado} un.`;
    document.getElementById('statPosiciones').innerText = `${posOcupadas}`;
    document.getElementById('totalCargadosBadge').innerHTML = `<i class="fa-solid fa-circle-check me-1"></i>${service.movimientos.length} Registros`;
}

function renderStockConsolidado() {
    renderStockCategoria('producto_terminado', 'ProductoTerminado');
    renderStockCategoria('materia_prima', 'MateriaPrima');
    renderStockCategoria('producto_rechazado', 'ProductoRechazado');
    renderStockCategoria('otros', 'Otros');
}

function renderStockCategoria(categoria, sufijo) {
    const stock = service.obtenerStockConsolidado().filter(item => item.categoria === categoria);
    const txt = document.getElementById(`stockSearch${sufijo}`).value.toLowerCase().trim();
    const filtrados = stock.filter(item =>
        item.posicion.toLowerCase().includes(txt) ||
        item.producto.toLowerCase().includes(txt) ||
        item.lote.toLowerCase().includes(txt)
    );
    const tbody = document.getElementById(`stockTable${sufijo}`);
    tbody.replaceChildren();
    let totalFiltrado = 0;
    let totalKg = 0;

    filtrados.forEach(s => {
        totalFiltrado += s.cantidad;
        const kgPorUnidad = obtenerKgPorUnidad(s.presentacion);
        const kgFila = kgPorUnidad === null ? null : s.cantidad * kgPorUnidad;
        if (kgFila !== null) totalKg += kgFila;
        const estadoLote = s.estadoLote;
        const estado = estadoLote?.estado || 'cuarentena';
        const nombreEstado = estado === 'aprobado' ? 'Aprobado' : 'Cuarentena';
        const colorEstado = estado === 'aprobado' ? '#198754' : '#fd7e14';
        const colorTextoEstado = estado === 'aprobado' ? '#fff' : '#212529';
        const controlEstado = document.body.dataset.permisos.split(' ').includes('gestionar_lotes')
            ? `<div class="d-flex gap-1 mt-1">
                    <select class="form-select form-select-sm" data-estado-seleccionado aria-label="Cambiar estado de ${esc(s.producto)} lote ${esc(s.lote)}">
                        <option value="cuarentena" ${estado === 'cuarentena' ? 'selected' : ''}>Cuarentena</option>
                        <option value="aprobado" ${estado === 'aprobado' ? 'selected' : ''}>Aprobado</option>
                    </select>
                    <button class="btn btn-sm btn-outline-secondary" type="button" data-accion-estado-lote
                        data-producto="${esc(s.producto)}" data-lote="${esc(s.lote)}" aria-label="Guardar estado">Guardar</button>
                </div>`
            : '';
        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td><span class="badge bg-secondary">${esc(s.posicion)}</span></td>
            <td class="fw-semibold">${esc(s.producto)}</td>
            <td><span class="badge bg-light text-dark border">${esc(s.presentacion)}</span></td>
            <td><code>${esc(s.lote)}</code></td>
            <td class="text-end fw-bold text-success fs-6">${s.cantidad}</td>
            <td class="text-end fw-semibold">${kgFila === null ? 'No definido' : `${formatearKg(kgFila)} kg`}</td>
            <td>
                <span class="badge" style="background-color:${colorEstado};color:${colorTextoEstado};">${nombreEstado}${estadoLote?.manual ? ' · Manual' : ''}</span>
                ${controlEstado}
            </td>
        `;
        tbody.appendChild(tr);
    });

    if (!filtrados.length) {
        const fila = document.createElement('tr');
        fila.innerHTML = '<td colspan="7" class="text-center text-muted py-4">No hay existencias para esta categoría.</td>';
        tbody.appendChild(fila);
    }

    document.getElementById(`stockFooter${sufijo}`).innerText = totalFiltrado;
    document.getElementById(`stockKgFooter${sufijo}`).innerText = `${formatearKg(totalKg)} kg`;
    document.getElementById(`stockTotal${sufijo}`).innerText = `${totalFiltrado} un.`;
}

async function guardarEstadoLote(event) {
    const boton = event.target.closest('button[data-accion-estado-lote]');
    if (!boton) return;
    const select = boton.parentElement.querySelector('[data-estado-seleccionado]');
    boton.disabled = true;
    try {
        await service.actualizarEstadoLote(boton.dataset.producto, boton.dataset.lote, select.value);
        renderStockConsolidado();
        programarCambioAutomaticoEstadoLote();
    } catch (error) {
        alert(`No se pudo actualizar el estado del lote: ${error.message}`);
    } finally {
        boton.disabled = false;
    }
}

function programarCambioAutomaticoEstadoLote() {
    if (timerCambioEstadoLote !== null) clearTimeout(timerCambioEstadoLote);
    const expiraciones = [...service.estadosLote.values()]
        .filter(lote => lote.estado === 'cuarentena' && !lote.manual)
        .map(lote => Date.parse(lote.primerIngresoEn) + 10 * 24 * 60 * 60 * 1000)
        .filter(Number.isFinite);
    if (!expiraciones.length) {
        timerCambioEstadoLote = null;
        return;
    }

    const demora = Math.max(1000, Math.min(...expiraciones) - Date.now() + 100);
    timerCambioEstadoLote = setTimeout(refrescarEstadosLoteAutomaticos, demora);
}

async function refrescarEstadosLoteAutomaticos() {
    try {
        await service.cargarEstadosLotes();
        renderStockConsolidado();
        programarCambioAutomaticoEstadoLote();
    } catch (error) {
        alert(`No se pudo actualizar automáticamente el estado de los lotes: ${error.message}`);
        timerCambioEstadoLote = setTimeout(refrescarEstadosLoteAutomaticos, 60_000);
    }
}

function obtenerKgPorUnidad(presentacion) {
    const coincidencia = presentacion.match(/(\d+(?:[.,]\d+)?)\s*kg\b/i);
    if (!coincidencia) return null;
    const kg = Number(coincidencia[1].replace(',', '.'));
    return Number.isFinite(kg) && kg > 0 ? kg : null;
}

function formatearKg(cantidad) {
    return new Intl.NumberFormat('es-CO', { maximumFractionDigits: 2 }).format(cantidad);
}

function renderMapaPosiciones() {
    const mapPosData = service.obtenerMapaPosiciones();
    const mapContainer = document.getElementById('mapaPosiciones');
    mapContainer.innerHTML = '';
    mapContainer.style.cssText = 'display:grid; grid-template-columns:repeat(6, minmax(125px, 1fr)); min-width:820px; gap:12px; padding:8px;';

    Object.entries(mapPosData)
        .sort(([codigoA], [codigoB]) => compararPosiciones(codigoA, codigoB))
        .forEach(([posKey, datos]) => {
            const cantidad = Math.max(0, datos.cantidad || 0);
            const estaOcupada = cantidad > 0;
            const puestoDiv = document.createElement('button');
            puestoDiv.type = 'button';
            puestoDiv.className = 'position-tile';
            puestoDiv.style.cssText = 'min-height:96px; padding:12px 8px; border-radius:10px; text-align:center; font-weight:600; font-size:18px; cursor:pointer; transition:all 0.2s ease; border:2px solid transparent; line-height:1.3; overflow-wrap:anywhere;';

            if (datos.peligrosa) {
                puestoDiv.style.backgroundColor = '#dc3545';
                puestoDiv.style.color = 'white';
            } else if (estaOcupada) {
                const tieneMateriaPrima = datos.materiaPrimaTotal > 0;
                const tieneTerminado = datos.aluminioTotal + datos.magnesioTotal + datos.otroTotal > 0;
                const colorBase = tieneMateriaPrima
                    ? (tieneTerminado ? '#6f42c1' : '#20a779')
                    : (datos.aluminioTotal > 0 && datos.magnesioTotal > 0 ? '#6f42c1' : (datos.aluminioTotal > 0 ? '#0d6efd' : '#fd7e14'));
                puestoDiv.style.backgroundColor = colorBase;
                puestoDiv.style.color = 'white';
            } else {
                puestoDiv.style.backgroundColor = '#ffffff';
                puestoDiv.style.color = '#343a40';
                puestoDiv.style.border = '2px solid #adb5bd';
            }

            puestoDiv.innerHTML = `
                <div style="font-size:18px;font-weight:700;">${datos.peligrosa ? '⚠ ' : (estaOcupada ? '✓ ' : '')}${esc(posKey)}</div>
                ${datos.peligrosa && datos.tituloPeligro ? `<div style="font-size:14px;font-weight:700;margin-top:3px;">${esc(datos.tituloPeligro)}</div>` : ''}
                <div style="font-size:15px;margin-top:4px;">Total: ${cantidad}</div>
            `;
            puestoDiv.setAttribute('aria-label', `${posKey}, total ${cantidad}${datos.peligrosa ? `, peligrosa: ${datos.tituloPeligro}` : ''}`);
            puestoDiv.addEventListener('click', () => mostrarProductosPosicion(posKey));
            mapContainer.appendChild(puestoDiv);
        });

    const ocupadas = Object.values(mapPosData).filter(d => d.cantidad > 0).length;
    document.getElementById('posOcupadas').textContent = ocupadas;
    document.getElementById('posDisponibles').textContent = TOTAL_POSICIONES - ocupadas;
}

function compararPosiciones(codigoA, codigoB) {
    const a = codigoA.match(/^(\d+)([A-Z]+)$/);
    const b = codigoB.match(/^(\d+)([A-Z]+)$/);
    if (a && b) {
        return Number(a[1]) - Number(b[1]) || a[2].localeCompare(b[2]);
    }
    if (a) return -1;
    if (b) return 1;
    return codigoA.localeCompare(codigoB, 'es', { numeric: true });
}

function mostrarProductosPosicion(posicion) {
    const stock = service.obtenerStockConsolidado().filter(s => s.posicion === posicion);
    const datosPosicion = service.obtenerMapaPosiciones()[posicion] || {};
    document.getElementById('modalPosicionLabel').innerHTML = `<i class="fa-solid fa-box me-2"></i>Posición ${esc(posicion)}`;

    let html = '<div class="table-responsive"><table class="table table-hover align-middle"><thead class="table-light"><tr><th>Producto</th><th>Presentación</th><th>Lote</th><th>Estado</th><th class="text-end">Cantidad</th></tr></thead><tbody>';
    let total = 0;

    stock.forEach(p => {
        total += p.cantidad;
        const estado = service.estadosLote.get(service.claveLote(p.producto, p.lote));
        const aprobado = estado?.estado === 'aprobado';
        html += `<tr><td>${esc(p.producto)}</td><td>${esc(p.presentacion)}</td><td><code>${esc(p.lote)}</code></td><td><span class="badge" style="background-color:${aprobado ? '#198754' : '#fd7e14'};color:${aprobado ? '#fff' : '#212529'};">${aprobado ? 'Aprobado' : 'Cuarentena'}</span></td><td class="text-end fw-bold text-success">${p.cantidad} un.</td></tr>`;
    });

    if (!stock.length) html += '<tr><td colspan="5" class="text-center text-muted">No hay productos en esta posición.</td></tr>';
    html += `</tbody></table></div><div class="alert alert-info mt-3 mb-0"><strong>Total:</strong> ${total} unidades</div>`;
    if (datosPosicion.peligrosa) {
        html += `<div class="alert alert-danger mt-3 mb-0"><strong>⚠ ${esc(datosPosicion.tituloPeligro || 'Posición peligrosa')}</strong></div>`;
    }

    if (document.body.dataset.permisos.split(' ').includes('gestionar_lotes')) {
        html += `
            <form id="formPeligroPosicion" class="border rounded p-3 mt-3" data-codigo="${esc(posicion)}">
                <h6 class="fw-bold mb-3">Advertencia de seguridad</h6>
                <div class="form-check mb-2">
                    <input class="form-check-input" type="checkbox" id="posicionPeligrosa" ${datosPosicion.peligrosa ? 'checked' : ''}>
                    <label class="form-check-label fw-semibold" for="posicionPeligrosa">Marcar posición como peligrosa</label>
                </div>
                <label class="form-label" for="tituloPeligroPosicion">Título de la advertencia</label>
                <input class="form-control mb-2" id="tituloPeligroPosicion" maxlength="100" value="${esc(datosPosicion.tituloPeligro || '')}" ${datosPosicion.peligrosa ? 'required' : 'disabled'}>
                <button class="btn btn-danger btn-sm" type="submit">Guardar advertencia</button>
            </form>
        `;
    }
    document.getElementById('contenidoProductosPosicion').innerHTML = html;
    modalProductos.show();
}

async function guardarAlertaPeligroPosicion(event) {
    if (event.target.id !== 'formPeligroPosicion') return;
    event.preventDefault();
    const form = event.target;
    const peligrosa = document.getElementById('posicionPeligrosa').checked;
    const titulo = document.getElementById('tituloPeligroPosicion').value;
    try {
        await service.actualizarPeligroPosicion(form.dataset.codigo, peligrosa, titulo);
        renderMapaPosiciones();
        mostrarProductosPosicion(form.dataset.codigo);
    } catch (error) {
        alert(`No se pudo guardar la advertencia: ${error.message}`);
    }
}

function prepararNuevoRegistro() {
    document.getElementById('inventoryForm').reset();
    document.getElementById('editId').value = '';
    actualizarProductosPorCategoria(false);
    document.getElementById('modalRegistroLabel').innerHTML = `<i class="fa-solid fa-plus me-2"></i>Nuevo Movimiento`;
    document.getElementById('formFecha').value = new Date().toISOString().split('T')[0];
    actualizarCamposTraslado();
    modalRegistro.show();
}

function editarRegistro(id) {
    const item = service.movimientos.find(i => i.id == id);
    if (!item) return;
    if (item.trasladoId) {
        alert('Los movimientos de un traslado se gestionan como una operación completa. Elimine ambos registros y cree un nuevo traslado.');
        return;
    }

    document.getElementById('editId').value = item.id;
    document.getElementById('formFecha').value = item.fecha;
    document.getElementById('formMvto').value = item.mvto;
    const producto = service.catalogos.productos.find(p => p.nombre === item.producto);
    document.getElementById('formCategoriaProducto').value = producto?.categoria || '';
    actualizarProductosPorCategoria(false);
    document.getElementById('formPosicion').value = item.posicion;
    document.getElementById('formLote').value = item.lote;
    document.getElementById('formProducto').value = item.producto;
    document.getElementById('formPresentacion').value = item.presentacion;
    document.getElementById('formCantidad').value = item.cantidad;
    document.getElementById('formObservaciones').value = item.observaciones;
    actualizarCamposTraslado();

    document.getElementById('modalRegistroLabel').innerHTML = `<i class="fa-solid fa-pen-to-square me-2"></i>Editar Movimiento #${id}`;
    modalRegistro.show();
}

function actualizarCamposTraslado() {
    const esTraslado = document.getElementById('formMvto').value === 'Traslado';
    const destinoGroup = document.getElementById('destinoGroup');
    const destino = document.getElementById('formPosicionDestino');
    destinoGroup.classList.toggle('d-none', !esTraslado);
    destino.required = esTraslado;
    if (!esTraslado) destino.value = '';
}

async function guardarRegistro(e) {
    e.preventDefault();
    const datos = {
        id: document.getElementById('editId').value,
        fecha: document.getElementById('formFecha').value,
        mvto: document.getElementById('formMvto').value,
        posicion: document.getElementById('formPosicion').value,
        posicionDestino: document.getElementById('formPosicionDestino').value,
        lote: document.getElementById('formLote').value,
        producto: document.getElementById('formProducto').value,
        presentacion: document.getElementById('formPresentacion').value,
        cantidad: document.getElementById('formCantidad').value,
        observaciones: document.getElementById('formObservaciones').value
    };
    datos.crearPresentacionManual = !service.catalogos.presentaciones.some(
        presentacion => presentacion.activo &&
            presentacion.nombre.toLocaleLowerCase() === datos.presentacion.trim().toLocaleLowerCase()
    );

    try {
        let resultado;
        if (datos.mvto === 'Traslado') {
            if (datos.id) {
                throw new Error('Un traslado existente no se puede editar como un movimiento individual.');
            }
            resultado = await service.guardarTraslado(datos);
        } else {
            try {
                resultado = await service.guardarMovimiento(datos);
            } catch (error) {
                if (error.codigo !== 'confirmar_reingreso') throw error;
                if (!confirm(`⚠️ ${error.message}\n\n¿Está seguro de que desea ingresarlo nuevamente?`)) return;
                resultado = await service.guardarMovimiento({ ...datos, confirmarReingreso: true });
            }
        }
        if (datos.crearPresentacionManual) {
            const nombre = Array.isArray(resultado) ? resultado[0]?.presentacion : resultado?.presentacion;
            if (nombre && !service.catalogos.presentaciones.some(
                presentacion => presentacion.nombre.toLocaleLowerCase() === nombre.toLocaleLowerCase()
            )) {
                service.catalogos.presentaciones.push({ nombre, activo: true });
            }
            poblarCatalogos();
        }
        modalRegistro.hide();
        actualizarEstadoGeneral();
    } catch (err) {
        alert("Error al guardar: " + err.message);
    }
}

function prepararEliminacionRegistro(id) {
    const registro = service.movimientos.find(item => item.id === Number(id));
    if (!registro) {
        alert('No se encontró el registro. Actualiza la lista e inténtalo nuevamente.');
        return;
    }

    registroPendienteEliminar = registro.id;
    document.getElementById('deleteRecordId').textContent = `#${registro.id}`;
    document.getElementById('deleteRecordDate').textContent = registro.FechaFormateada;
    document.getElementById('deleteRecordMovement').textContent = registro.mvto;
    document.getElementById('deleteRecordPosition').textContent =
        registro.posicionDestino ? `${registro.posicion} → ${registro.posicionDestino}` : registro.posicion;
    document.getElementById('deleteRecordProduct').textContent = registro.producto;
    document.getElementById('deleteRecordPresentation').textContent = registro.presentacion;
    document.getElementById('deleteRecordLot').textContent = registro.lote;
    document.getElementById('deleteRecordQuantity').textContent = `${registro.cantidad} unidades`;
    document.getElementById('deleteRecordObservations').textContent = registro.observaciones || 'Sin observaciones';

    document.getElementById('confirmDeleteCheck').checked = false;
    document.getElementById('confirmDeleteCheck').disabled = false;
    document.getElementById('btnConfirmarEliminar').disabled = true;
    document.getElementById('deleteRecordError').classList.add('d-none');
    modalConfirmarEliminacion.show();
}

async function confirmarEliminarRegistro() {
    const checkbox = document.getElementById('confirmDeleteCheck');
    if (registroPendienteEliminar === null || !checkbox.checked) return;

    const boton = document.getElementById('btnConfirmarEliminar');
    const error = document.getElementById('deleteRecordError');
    const id = registroPendienteEliminar;
    checkbox.disabled = true;
    boton.disabled = true;
    error.classList.add('d-none');

    try {
        await service.eliminarRegistro(id);
        modalConfirmarEliminacion.hide();
        actualizarEstadoGeneral();
    } catch (err) {
        error.textContent = `No se pudo eliminar el registro: ${err.message}`;
        error.classList.remove('d-none');
        checkbox.disabled = false;
        boton.disabled = !checkbox.checked;
    }
}

function limpiarConfirmacionEliminacion() {
    registroPendienteEliminar = null;
    document.getElementById('confirmDeleteCheck').checked = false;
    document.getElementById('confirmDeleteCheck').disabled = false;
    document.getElementById('btnConfirmarEliminar').disabled = true;
}

async function borrarTodo() {
    if (confirm("⚠️ ¿Estás seguro de ELIMINAR TODOS LOS REGISTROS?") && prompt("Escribe ELIMINAR para confirmar:") === 'ELIMINAR') {
        try {
            await service.borrarTodo();
            actualizarEstadoGeneral();
        } catch (err) {
            alert("Error al eliminar todo: " + err.message);
        }
    }
}

const TAMANO_LOTE = 50;

async function leerExcel(e) {
    const input = e.target;
    const file = input.files[0];
    if (!file) return;
    let filas;
    try {
        const workbook = XLSX.read(new Uint8Array(await file.arrayBuffer()), { type: 'array' });
        const sheet = workbook.Sheets[workbook.SheetNames[0]];
        const raw = XLSX.utils.sheet_to_json(sheet, { raw: false });
        // __rowNum__ es la fila real de la hoja (base 0): se usa para señalar errores en el Excel.
        filas = raw.map(row => ({ filaExcel: (row.__rowNum__ ?? 0) + 1, datos: filaExcelARegistro(row) }));
    } catch (err) {
        alert('No se pudo leer el archivo: ' + err.message);
        return;
    } finally {
        input.value = ''; // permite volver a seleccionar el mismo archivo
    }
    await ejecutarImportacion(file.name, filas);
}

function filaExcelARegistro(row) {
    let col = (row['Columna'] || '').toString().trim();
    let fila = (row['Fila'] || '').toString().trim();
    let pos = (col && fila && col !== '0' && fila !== '0') ? `${col}${fila}` : (row['posicion'] || row['Posición'] || 'Sin Ubicar');

    let prod = 'Otro';
    if (row['Aluminio'] === 'X') prod = 'Aluminio';
    else if (row['Magnesio'] === 'X') prod = 'Magnesio';
    else if (row['producto'] || row['Producto']) prod = row['producto'] || row['Producto'];

    let pres = 'Otra';
    if (row['125'] === 'X') pres = '125 kg';
    else if (row['200'] === 'X') pres = '200 kg';
    else if (row['presentacion'] || row['Presentación']) pres = row['presentacion'] || row['Presentación'];

    let fechaStr = String(row['Fecha'] || row['fecha'] || new Date().toISOString().split('T')[0]).trim();
    if (fechaStr.includes('/')) {
        const [dia, mes, anio] = fechaStr.split('/');
        fechaStr = `${anio}-${mes.padStart(2, '0')}-${dia.padStart(2, '0')}`;
    }

    return {
        fecha: fechaStr,
        mvto: row['Mvto'] || row['mvto'] || 'Ingreso',
        posicion: pos,
        producto: prod,
        presentacion: pres,
        lote: (row['Lote'] || row['lote'] || '-').toString().trim(),
        cantidad: parseInt(row['Cantidad'] || row['cantidad']) || 0,
        observaciones: (row['Observaciones'] || row['observaciones'] || '').toString().trim()
    };
}

async function ejecutarImportacion(nombreArchivo, filas) {
    // Mismo orden que aplica el servidor (fecha y, en la misma fecha, ingresos primero),
    // para que una salida no llegue en un lote anterior al de su ingreso.
    const peso = f => (String(f.datos.mvto).toLowerCase() === 'ingreso' ? 0 : 1);
    filas.sort((a, b) => a.datos.fecha.localeCompare(b.datos.fecha) || peso(a) - peso(b) || a.filaExcel - b.filaExcel);

    const estado = { total: filas.length, procesados: 0, cargados: 0, fallidos: [], detener: false };
    importacionActual = estado;
    prepararModalImportacion(nombreArchivo, estado);
    modalImportacion.show();

    let error = null;
    for (let inicio = 0; inicio < filas.length && !estado.detener; inicio += TAMANO_LOTE) {
        let lote = filas.slice(inicio, inicio + TAMANO_LOTE);
        try {
            while (lote.length && !estado.detener) {
                const resultado = await service.importarLote(lote.map(f => f.datos));
                estado.cargados += resultado.importados;
                resultado.fallidos.forEach(f => estado.fallidos.push({ ...lote[f.indice], error: f.error }));
                const pendientes = (resultado.pendientes || []).map(indice => lote[indice]);
                estado.procesados += lote.length - pendientes.length;
                lote = pendientes;
                actualizarModalImportacion(estado);
                if (resultado.confirmacion) {
                    const fila = lote[0];
                    if (confirm(`⚠️ Fila ${fila.filaExcel}: ${resultado.confirmacion.error}\n\n¿Está seguro de que desea ingresarlo nuevamente?`)) {
                        fila.datos = { ...fila.datos, confirmarReingreso: true };
                    } else {
                        estado.fallidos.push({ ...fila, error: 'Reingreso no confirmado.' });
                        estado.procesados += 1;
                        lote.shift();
                        actualizarModalImportacion(estado);
                    }
                }
            }
        } catch (err) {
            // Si un lote no responde se detiene todo: las filas restantes quedan como "no cargadas".
            error = err.message;
            break;
        }
    }

    try {
        await service.cargarDatos();
        actualizarEstadoGeneral();
    } catch (err) {
        error = error || `Los datos se importaron, pero no se pudo refrescar la tabla: ${err.message}`;
    }
    finalizarImportacion(estado, error);
}

function prepararModalImportacion(nombreArchivo, estado) {
    document.getElementById('importArchivo').textContent = `Archivo: ${nombreArchivo}`;
    document.getElementById('importBarra').className = 'progress-bar progress-bar-striped progress-bar-animated';
    document.getElementById('importMensaje').className = 'alert d-none';
    document.getElementById('importFallidosBody').replaceChildren();
    document.getElementById('importFallidosBloque').classList.add('d-none');
    const detener = document.getElementById('btnDetenerImportacion');
    detener.classList.remove('d-none');
    detener.disabled = false;
    detener.textContent = 'Detener';
    document.getElementById('btnCerrarImportacion').disabled = true;
    actualizarModalImportacion(estado);
}

function actualizarModalImportacion(estado) {
    const porcentaje = estado.total ? Math.round((estado.procesados / estado.total) * 100) : 100;
    const barra = document.getElementById('importBarra');
    barra.style.width = `${porcentaje}%`;
    barra.textContent = `${porcentaje}%`;
    barra.parentElement.setAttribute('aria-valuenow', porcentaje);
    document.getElementById('importEstado').textContent = `Procesando ${estado.procesados} de ${estado.total} filas...`;
    document.getElementById('importTotal').textContent = estado.total;
    document.getElementById('importCargados').textContent = estado.cargados;
    document.getElementById('importFallidos').textContent = estado.fallidos.length;
    document.getElementById('importNoCargados').textContent = estado.total - estado.procesados;
    renderFallidosImportacion(estado.fallidos);
}

function renderFallidosImportacion(fallidos) {
    const bloque = document.getElementById('importFallidosBloque');
    bloque.classList.toggle('d-none', fallidos.length === 0);
    const tbody = document.getElementById('importFallidosBody');
    tbody.innerHTML = [...fallidos]
        .sort((a, b) => a.filaExcel - b.filaExcel)
        .map(f => `<tr>
            <td class="fw-bold">${f.filaExcel}</td>
            <td>${esc(f.datos.posicion)}</td>
            <td><code>${esc(f.datos.lote)}</code></td>
            <td>${f.datos.cantidad}</td>
            <td class="text-danger small">${esc(f.error)}</td>
        </tr>`).join('');
}

function finalizarImportacion(estado, error) {
    const noCargados = estado.total - estado.procesados;
    const barra = document.getElementById('importBarra');
    const color = error ? 'bg-danger' : (estado.fallidos.length || noCargados) ? 'bg-warning' : 'bg-success';
    barra.className = `progress-bar ${color}`;
    actualizarModalImportacion(estado);

    let titulo = 'Importación finalizada.';
    if (error) titulo = 'La importación se interrumpió.';
    else if (estado.detener) titulo = 'Importación detenida por el usuario.';
    else if (!estado.total) titulo = 'El archivo no tiene filas con datos.';
    document.getElementById('importEstado').textContent = titulo;

    const mensaje = document.getElementById('importMensaje');
    mensaje.className = `alert ${error ? 'alert-danger' : estado.fallidos.length ? 'alert-warning' : 'alert-success'} mb-3`;
    mensaje.textContent = error
        ? `Error: ${error} Las filas cargadas antes del error se conservaron.`
        : `Se cargaron ${estado.cargados} de ${estado.total} filas.`
          + (estado.fallidos.length ? ` ${estado.fallidos.length} fallaron: revisa el detalle abajo.` : '')
          + (noCargados ? ` ${noCargados} no se enviaron.` : '');

    document.getElementById('btnDetenerImportacion').classList.add('d-none');
    document.getElementById('btnCerrarImportacion').disabled = false;
    importacionActual = null;
    ultimaImportacionFallidos = [...estado.fallidos].sort((a, b) => a.filaExcel - b.filaExcel);
}

function detenerImportacion() {
    if (!importacionActual) return;
    importacionActual.detener = true;
    const boton = document.getElementById('btnDetenerImportacion');
    boton.disabled = true;
    boton.textContent = 'Deteniendo...';
}

function descargarFallidosImportacion() {
    const celda = valor => `"${String(valor ?? '').replace(/"/g, '""')}"`;
    const filas = ultimaImportacionFallidos.map(f => [
        f.filaExcel, f.datos.fecha, f.datos.mvto, f.datos.posicion, f.datos.producto,
        f.datos.presentacion, f.datos.lote, f.datos.cantidad, f.error
    ].map(celda).join(','));
    const csv = '\ufeff' + ['Fila Excel,Fecha,Movimiento,Posicion,Producto,Presentacion,Lote,Cantidad,Motivo', ...filas].join('\n');
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
    link.download = `errores_importacion_${new Date().toISOString().split('T')[0]}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 500);
}

function detalleErrores(resultado) {
    if (!resultado.rechazados) return '';
    const lista = (resultado.errores || []).slice(0, 10).join('\n');
    return `\n\nRechazados: ${resultado.rechazados}\n${lista}`;
}

function exportarExcel() {
    const data = service.movimientos.map(i => ({
        "ID": i.id,
        "Fecha": i.FechaFormateada,
        "Registrado": i.RegistroFormateado,
        "Movimiento": i.mvto,
        "Posición": i.posicion,
        "Producto": i.producto,
        "Presentación": i.presentacion,
        "Lote": i.lote,
        "Cantidad": i.cantidad,
        "Observaciones": i.observaciones
    }));

    const worksheet = XLSX.utils.json_to_sheet(data);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, "Inventario");
    XLSX.writeFile(workbook, `Inventario_Kemik_${new Date().toISOString().split('T')[0]}.xlsx`);
}

function exportarCSV() {
    let csv = "ID,Fecha,Registrado,Movimiento,Posicion,Producto,Presentacion,Lote,Cantidad,Observaciones\n";
    service.movimientos.forEach(i => {
        csv += `"${i.id}","${i.FechaFormateada}","${i.RegistroFormateado}","${i.mvto}","${i.posicion}","${i.producto}","${i.presentacion}","${i.lote}",${i.cantidad},"${i.observaciones}"\n`;
    });

    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `inventario_kemik_${new Date().toISOString().split('T')[0]}.csv`;
    link.click();
}

function exportarBackupJSON() {
    const backup = {
        version: 1,
        exportadoEn: new Date().toISOString(),
        registros: service.movimientos.map(item => ({
            id: item.id,
            fecha: item.fecha,
            creadoEn: item.creadoEn,
            creadoPor: item.creadoPor,
            mvto: item.mvto,
            posicion: item.posicion,
            producto: item.producto,
            presentacion: item.presentacion,
            lote: item.lote,
            cantidad: item.cantidad,
            observaciones: item.observaciones,
            trasladoId: item.trasladoId,
            esTraslado: item.esTraslado
        }))
    };

    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json;charset=utf-8;' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `inventario_kemik_backup_${new Date().toISOString().split('T')[0]}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 500);
}

async function importarBackupJSON(e) {
    const file = e.target.files[0];
    if (!file) return;

    try {
        const text = await file.text();
        const backup = JSON.parse(text);
        const registros = Array.isArray(backup?.registros) ? backup.registros : Array.isArray(backup) ? backup : null;

        if (!registros || registros.length === 0) {
            throw new Error('El archivo JSON no contiene registros válidos para restaurar.');
        }

        const confirmar = confirm(`Se reemplazarán los registros actuales por ${registros.length} del backup. ¿Deseas continuar?`);
        if (!confirmar) {
            e.target.value = '';
            return;
        }

        const resultado = await service.restaurarDesdeJSON(registros);
        alert(`Backup restaurado: ${resultado.importados} registros.${detalleErrores(resultado)}`);
        actualizarEstadoGeneral();
    } catch (err) {
        alert('Error al importar backup JSON: ' + err.message);
    } finally {
        e.target.value = '';
    }
}