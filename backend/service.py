from __future__ import annotations

import re
import secrets
import unicodedata
import uuid
from contextlib import contextmanager
from datetime import date, datetime, timedelta, timezone
from typing import Any, Iterator, Optional

from sqlalchemy import text
from sqlalchemy.orm import sessionmaker

from . import models as m
from .domain import POSICIONES_PISO, SIN_UBICAR, Movimiento
from .repository import InventarioRepository

MAX_REGISTROS_POR_CARGA = 5000
_CODIGO_GRILLA = re.compile(r"^(\d{1,3})([A-Z]{1,2})$")
_CAPACIDAD_CANECAS = 5
_PRESENTACIONES_CANECAS = {"125 kg", "200 kg"}
_HIDROXIDOS = {
    "aluminio": "aluminio",
    "hidroxido de aluminio": "aluminio",
    "magnesio": "magnesio",
    "hidroxido de magnesio": "magnesio",
}

Clave = tuple  # (ubicacion_id, producto_id, presentacion_id, lote)


class ConflictoError(ValueError):
    """El recurso ya existe (se responde con HTTP 409)."""


class ConfirmacionReingresoError(ValueError):
    """Un ingreso requiere confirmación por una salida anterior."""


class ServicioBase:
    def __init__(self, session_factory: sessionmaker) -> None:
        self._session_factory = session_factory

    @contextmanager
    def transaccion(self) -> Iterator[InventarioRepository]:
        """Unidad de trabajo: confirma al salir o deshace todo si ocurre un error."""
        with self._session_factory.begin() as session:
            yield InventarioRepository(session)


class InventarioService(ServicioBase):

    @staticmethod
    def _utc_datetime(value: datetime) -> datetime:
        if value.tzinfo is None:
            return value.replace(tzinfo=timezone.utc)
        return value

    @classmethod
    def _estado_automatico(cls, primer_ingreso_en: datetime) -> str:
        primer_ingreso_en = cls._utc_datetime(primer_ingreso_en)
        return "aprobado" if m.ahora() >= primer_ingreso_en + timedelta(days=10) else "cuarentena"

    @classmethod
    def _asegurar_estado_lote(
        cls, repo: InventarioRepository, producto: m.Producto, lote: str,
    ) -> m.EstadoLote:
        estado = repo.estado_lote(producto.id, lote, bloquear=True)
        if estado is not None:
            return estado
        primer_ingreso_en = repo.primer_ingreso_lote(producto.id, lote) or m.ahora()
        estado = repo.agregar(m.EstadoLote(
            producto_id=producto.id,
            lote=lote,
            estado=cls._estado_automatico(primer_ingreso_en),
            primer_ingreso_en=primer_ingreso_en,
            manual=False,
            actualizado_en=m.ahora(),
        ))
        return estado

    @classmethod
    def _serializar_estado_lote(
        cls, estado: m.EstadoLote, producto: str, categoria: str,
    ) -> dict[str, Any]:
        primer_ingreso = cls._utc_datetime(estado.primer_ingreso_en)
        return {
            "producto": producto,
            "categoria": categoria,
            "lote": estado.lote,
            "estado": estado.estado,
            "primerIngresoEn": primer_ingreso.isoformat(),
            "manual": estado.manual,
        }

    # --- Conversión ------------------------------------------------------

    @staticmethod
    def _a_dominio(fila: m.Movimiento) -> Movimiento:
        return Movimiento(
            id=fila.id, fecha=fila.fecha.isoformat(), mvto=fila.tipo,
            posicion=fila.ubicacion.codigo if fila.ubicacion else SIN_UBICAR,
            producto=fila.producto.nombre, presentacion=fila.presentacion.nombre,
            lote=fila.lote, cantidad=fila.cantidad, observaciones=fila.observaciones,
            traslado_id=fila.traslado_id,
            creado_por=fila.creado_por.username if fila.creado_por else "",
            creado_en=(
                fila.creado_en.replace(tzinfo=timezone.utc)
                if fila.creado_en and fila.creado_en.tzinfo is None
                else fila.creado_en
            ).isoformat() if fila.creado_en else "",
        )

    @staticmethod
    def _clave(fila: m.Movimiento) -> Clave:
        return (fila.ubicacion_id, fila.producto_id, fila.presentacion_id, fila.lote)

    @staticmethod
    def _describir(fila: m.Movimiento) -> str:
        posicion = fila.ubicacion.codigo if fila.ubicacion else SIN_UBICAR
        return (f"#{fila.id} {fila.tipo} {fila.cantidad} x {fila.producto.nombre} {fila.presentacion.nombre} "
                f"lote {fila.lote} en {posicion}")

    # --- Resolución de catálogos ------------------------------------------

    def _resolver_ubicacion(self, repo: InventarioRepository, codigo: str, bloquear: bool = False,
                            crear_faltantes: bool = False) -> Optional[m.Ubicacion]:
        if codigo == SIN_UBICAR:
            return None
        ubicacion = repo.ubicacion_por_codigo(codigo, bloquear)
        if ubicacion is None and crear_faltantes:
            grilla = _CODIGO_GRILLA.match(codigo)
            ubicacion = repo.agregar(m.Ubicacion(
                codigo=codigo[:20],
                fila=int(grilla.group(1)) if grilla else None,
                columna=grilla.group(2) if grilla else None,
            ))
        if ubicacion is None or not ubicacion.activo:
            raise ValueError(f"La posición '{codigo}' no existe. Usa fila + columna, por ejemplo 12C.")
        return ubicacion

    def _resolver(self, repo: InventarioRepository, mov: Movimiento, bloquear: bool = True,
                  crear_faltantes: bool = False, crear_presentacion_manual: bool = False
                  ) -> tuple[m.Producto, m.Presentacion, Optional[m.Ubicacion]]:
        # Bloquear la fila del producto serializa las escrituras concurrentes de ese producto
        # (en PostgreSQL); así dos usuarios no pueden sacar el mismo stock a la vez.
        producto = repo.producto_por_nombre(mov.producto, bloquear=bloquear)
        if producto is None or not producto.activo:
            raise ValueError(
                f"El producto '{mov.producto}' no está registrado en el catálogo. "
                "Un administrador debe crearlo y asignarle una categoría."
            )
        presentacion = repo.presentacion_por_nombre(mov.presentacion)
        if presentacion is None and crear_presentacion_manual:
            nombre_presentacion = self._validar_nombre(mov.presentacion, 30)
            presentacion = repo.agregar(m.Presentacion(nombre=nombre_presentacion))
        if presentacion is None and crear_faltantes:
            presentacion = repo.agregar(m.Presentacion(nombre=mov.presentacion[:30]))
        if presentacion is None or not presentacion.activo:
            raise ValueError(f"La presentación '{mov.presentacion}' no está registrada en el catálogo.")
        ubicacion = self._resolver_ubicacion(
            repo, mov.posicion, crear_faltantes=crear_faltantes,
        )
        return producto, presentacion, ubicacion

    # --- Reglas de negocio -------------------------------------------------

    @staticmethod
    def _bloquear_posiciones(repo: InventarioRepository, posiciones: set[str]) -> None:
        for codigo in sorted(posiciones - {SIN_UBICAR}):
            repo.ubicacion_por_codigo(codigo, bloquear=True)

    @staticmethod
    def _ocupacion_canecas(repo: InventarioRepository) -> dict[str, dict[str, int]]:
        ocupacion: dict[str, dict[str, int]] = {}
        for posicion, producto, categoria, presentacion, _lote, saldo in repo.stock():
            nombre = "".join(
                c for c in unicodedata.normalize("NFKD", producto.casefold())
                if not unicodedata.combining(c)
            )
            nombre = " ".join(nombre.split())
            hidroxido = _HIDROXIDOS.get(nombre)
            if (posicion and categoria == "producto_terminado" and hidroxido
                    and presentacion in _PRESENTACIONES_CANECAS):
                cantidades = ocupacion.setdefault(posicion, {})
                cantidades[hidroxido] = cantidades.get(hidroxido, 0) + int(saldo)
        return ocupacion

    @staticmethod
    def _verificar_capacidad(
        repo: InventarioRepository, antes: dict[str, dict[str, int]],
        posiciones: set[str], cantidad_sugerida: Optional[int] = None,
    ) -> None:
        despues = InventarioService._ocupacion_canecas(repo)
        for posicion in sorted(posiciones - {SIN_UBICAR, *POSICIONES_PISO}):
            anterior = antes.get(posicion, {})
            actual = despues.get(posicion, {})
            for hidroxido, cantidad_actual in actual.items():
                aumento = cantidad_actual - anterior.get(hidroxido, 0)
                otros = [nombre for nombre, cantidad in actual.items() if nombre != hidroxido and cantidad]
                if aumento <= 0 or (cantidad_actual <= _CAPACIDAD_CANECAS and not otros):
                    continue
                cantidad = cantidad_sugerida if cantidad_sugerida is not None else aumento
                sugerencias = []
                pisos = []
                for ubicacion in repo.listar_ubicaciones():
                    if ubicacion.codigo in posiciones or ubicacion.peligrosa:
                        continue
                    if ubicacion.codigo in POSICIONES_PISO:
                        pisos.append(ubicacion.codigo)
                        continue
                    existente = despues.get(ubicacion.codigo, {})
                    if (cantidad <= _CAPACIDAD_CANECAS - existente.get(hidroxido, 0)
                            and not any(
                                cantidad_existente
                                for nombre, cantidad_existente in existente.items()
                                if nombre != hidroxido
                            )):
                        sugerencias.append(ubicacion.codigo)
                disponibles = sugerencias[:8] + pisos
                detalle = (
                    f" Ya contiene canecas de hidróxido de {', '.join(otros)}; "
                    "no se pueden mezclar productos."
                    if otros else ""
                )
                alternativas = ", ".join(disponibles) if disponibles else "ninguna"
                etiqueta = "Posiciones disponibles (hasta 8 posiciones de estantería y pisos)"
                raise ValueError(
                    f"La posición {posicion} no admite la operación: capacidad máxima de "
                    f"{_CAPACIDAD_CANECAS} canecas de hidróxido de {hidroxido}, combinando presentaciones.{detalle} "
                    f"{etiqueta} para {cantidad} caneca(s): {alternativas}."
                )

    @staticmethod
    def _validar_basico(mov: Movimiento) -> None:
        if mov.mvto == "Traslado":
            raise ValueError("Los traslados se registran con la opción Traslado, indicando origen y destino.")
        if mov.mvto not in m.TIPOS_MOVIMIENTO:
            raise ValueError(f"Tipo de movimiento inválido: '{mov.mvto}'.")
        if mov.cantidad <= 0:
            raise ValueError("La cantidad debe ser mayor que cero.")

    def _validar_reglas(self, repo: InventarioRepository, mov: Movimiento, producto: m.Producto,
                        presentacion: m.Presentacion, confirmar_reingreso: bool) -> None:
        self._validar_basico(mov)
        if mov.mvto != "Ingreso":
            return
        if (not confirmar_reingreso and mov.lote != "-"
                and repo.lote_tiene_salida(mov.lote, producto.id, presentacion.id, mov.id)):
            raise ConfirmacionReingresoError(
                f"El lote {mov.lote} de {producto.nombre} ({presentacion.nombre}) ya registró una salida."
            )

    @staticmethod
    def _verificar_saldos(repo: InventarioRepository, claves: dict[Clave, str]) -> None:
        """Invariante: ningún lote puede quedar con saldo negativo en ninguna ubicación."""
        for (ubicacion_id, producto_id, presentacion_id, lote), posicion in claves.items():
            saldo = repo.saldo_lote(ubicacion_id, producto_id, presentacion_id, lote)
            if saldo < 0:
                raise ValueError(
                    f"Stock insuficiente del lote {lote} en {posicion}: la operación dejaría el saldo en {saldo}."
                )

    @staticmethod
    def _nueva_fila(mov: Movimiento, tipo: str, producto: m.Producto, presentacion: m.Presentacion,
                    ubicacion: Optional[m.Ubicacion], usuario_id: Optional[int],
                    traslado_id: Optional[str] = None, observaciones: Optional[str] = None) -> m.Movimiento:
        return m.Movimiento(
            fecha=date.fromisoformat(mov.fecha), tipo=tipo, producto=producto, presentacion=presentacion,
            ubicacion=ubicacion, lote=mov.lote, cantidad=mov.cantidad,
            observaciones=mov.observaciones if observaciones is None else observaciones,
            traslado_id=traslado_id, creado_por_id=usuario_id,
        )

    def _registrar(self, repo: InventarioRepository, mov: Movimiento, usuario_id: Optional[int],
                   crear_presentacion_manual: bool = False, confirmar_reingreso: bool = False) -> m.Movimiento:
        """Crea o edita un movimiento individual aplicando todas las reglas."""
        mov.traslado_id, mov.es_traslado = None, False
        claves: dict[Clave, str] = {}
        fila = None
        if mov.id:
            fila = repo.obtener_movimiento(mov.id)
            if fila is None:
                raise LookupError(f"El movimiento #{mov.id} no existe.")
            if fila.traslado_id:
                raise ValueError("Los movimientos de un traslado no se editan: elimina el traslado y regístralo de nuevo.")
            claves[self._clave(fila)] = fila.ubicacion.codigo if fila.ubicacion else SIN_UBICAR

        producto, presentacion, ubicacion = self._resolver(
            repo, mov, crear_presentacion_manual=crear_presentacion_manual,
        )
        self._validar_reglas(repo, mov, producto, presentacion, confirmar_reingreso)
        posiciones = {mov.posicion}
        if fila is not None:
            posiciones.add(fila.ubicacion.codigo if fila.ubicacion else SIN_UBICAR)
        self._bloquear_posiciones(repo, posiciones)
        ocupacion_antes = self._ocupacion_canecas(repo)
        nuevo_movimiento = fila is None
        saldo_sin_lote_antes = (
            repo.saldo_producto_lote(producto.id, mov.lote)
            if nuevo_movimiento and mov.mvto == "Ingreso" and mov.lote == "-"
            else 0
        )

        if fila is None:
            fila = repo.agregar(self._nueva_fila(mov, mov.mvto, producto, presentacion, ubicacion, usuario_id))
        else:
            fila.fecha = date.fromisoformat(mov.fecha)
            fila.tipo = mov.mvto
            fila.producto, fila.presentacion, fila.ubicacion = producto, presentacion, ubicacion
            fila.lote, fila.cantidad, fila.observaciones = mov.lote, mov.cantidad, mov.observaciones
            fila.actualizado_por_id, fila.actualizado_en = usuario_id, m.ahora()
            repo.session.flush()
        if mov.mvto == "Ingreso":
            if nuevo_movimiento and mov.lote == "-" and saldo_sin_lote_antes == 0:
                estado_existente = repo.estado_lote(producto.id, mov.lote, bloquear=True)
                if estado_existente is None:
                    repo.agregar(m.EstadoLote(
                        producto_id=producto.id,
                        lote=mov.lote,
                        estado="cuarentena",
                        primer_ingreso_en=fila.creado_en or m.ahora(),
                        manual=False,
                        actualizado_en=m.ahora(),
                    ))
                else:
                    estado_existente.estado = "cuarentena"
                    estado_existente.primer_ingreso_en = fila.creado_en or m.ahora()
                    estado_existente.manual = False
                    estado_existente.actualizado_en = m.ahora()
            else:
                self._asegurar_estado_lote(repo, producto, mov.lote)
        claves[self._clave(fila)] = ubicacion.codigo if ubicacion else SIN_UBICAR
        self._verificar_saldos(repo, claves)
        self._verificar_capacidad(
            repo, ocupacion_antes, posiciones, mov.cantidad if mov.mvto == "Ingreso" else None,
        )
        return fila

    # --- Casos de uso ------------------------------------------------------

    def verificar_conexion(self) -> None:
        with self.transaccion() as repo:
            repo.session.execute(text("SELECT 1"))

    def listar(self) -> list[dict[str, Any]]:
        with self.transaccion() as repo:
            return [self._a_dominio(fila).to_dict() for fila in repo.listar_movimientos()]

    def guardar_movimiento(self, data: dict[str, Any], usuario_id: Optional[int]) -> dict[str, Any]:
        mov = Movimiento.from_dict(data)
        with self.transaccion() as repo:
            fila = self._registrar(
                repo, mov, usuario_id,
                crear_presentacion_manual=bool(data.get("crearPresentacionManual")),
                confirmar_reingreso=data.get("confirmarReingreso") is True,
            )
            repo.registrar_auditoria(usuario_id, "movimiento.editar" if mov.id else "movimiento.crear", self._describir(fila))
            return self._a_dominio(fila).to_dict()

    def guardar_traslado(self, data: dict[str, Any], usuario_id: Optional[int]) -> list[dict[str, Any]]:
        mov = Movimiento.from_dict(data)
        if not mov.posicion_destino or SIN_UBICAR in (mov.posicion, mov.posicion_destino):
            raise ValueError("El traslado requiere una posición de origen y una posición de destino válidas.")
        if mov.posicion == mov.posicion_destino:
            raise ValueError("La posición de origen y destino deben ser diferentes.")
        if mov.cantidad <= 0:
            raise ValueError("La cantidad debe ser mayor que cero.")
        mov.mvto = "Salida"
        with self.transaccion() as repo:
            producto, presentacion, origen = self._resolver(
                repo, mov, crear_presentacion_manual=bool(data.get("crearPresentacionManual")),
            )
            destino = self._resolver_ubicacion(repo, mov.posicion_destino)
            posiciones = {mov.posicion, mov.posicion_destino}
            self._bloquear_posiciones(repo, posiciones)
            ocupacion_antes = self._ocupacion_canecas(repo)
            disponible = repo.saldo_lote(origen.id, producto.id, presentacion.id, mov.lote)
            if mov.cantidad > disponible:
                raise ValueError(f"Stock insuficiente para trasladar. Disponible en {origen.codigo}: {disponible}.")
            traslado_id = f"TR-{uuid.uuid4().hex[:12]}"
            observaciones = mov.observaciones or f"Traslado de {origen.codigo} a {destino.codigo}"
            filas = [
                repo.agregar(self._nueva_fila(mov, tipo, producto, presentacion, ubicacion, usuario_id, traslado_id, observaciones))
                for tipo, ubicacion in (("Salida", origen), ("Ingreso", destino))
            ]
            self._verificar_capacidad(repo, ocupacion_antes, posiciones, mov.cantidad)
            self._asegurar_estado_lote(repo, producto, mov.lote)
            repo.registrar_auditoria(usuario_id, "traslado.crear", f"{traslado_id}: " + "; ".join(map(self._describir, filas)))
            return [self._a_dominio(fila).to_dict() for fila in filas]

    def eliminar(self, id_: int, usuario_id: Optional[int]) -> None:
        with self.transaccion() as repo:
            fila = repo.obtener_movimiento(id_)
            if fila is None:
                raise LookupError(f"El movimiento #{id_} no existe.")
            repo.producto_por_nombre(fila.producto.nombre, bloquear=True)
            filas = repo.movimientos_de_traslado(fila.traslado_id) if fila.traslado_id else [fila]
            posiciones = {f.ubicacion.codigo if f.ubicacion else SIN_UBICAR for f in filas}
            self._bloquear_posiciones(repo, posiciones)
            ocupacion_antes = self._ocupacion_canecas(repo)
            claves = {self._clave(f): (f.ubicacion.codigo if f.ubicacion else SIN_UBICAR) for f in filas}
            descripcion = "; ".join(map(self._describir, filas))
            repo.eliminar_movimientos(filas)
            self._verificar_saldos(repo, claves)
            self._verificar_capacidad(repo, ocupacion_antes, posiciones)
            repo.registrar_auditoria(usuario_id, "movimiento.eliminar", descripcion)

    def borrar_todo(self, usuario_id: Optional[int]) -> int:
        with self.transaccion() as repo:
            repo.borrar_estados_lote()
            borrados = repo.borrar_movimientos()
            repo.registrar_auditoria(usuario_id, "movimientos.borrar_todo", f"{borrados} movimientos eliminados")
            return borrados

    @staticmethod
    def _validar_lista(registros: Any) -> list[Any]:
        if not isinstance(registros, list) or not registros:
            raise ValueError("No se recibieron registros.")
        if len(registros) > MAX_REGISTROS_POR_CARGA:
            raise ValueError(f"Máximo {MAX_REGISTROS_POR_CARGA} registros por carga.")
        return registros

    def importar(self, registros: Any, usuario_id: Optional[int]) -> dict[str, Any]:
        """Importa registros nuevos validando cada uno; los inválidos se rechazan sin detener la carga.

        El frontend envía el Excel en lotes para mostrar el progreso, por eso un lote
        donde todo falla no es un error: se devuelve el detalle de cada rechazo.
        Si un reingreso necesita confirmación, se detiene antes de procesarlo y se
        devuelven sus índices pendientes en el orden en que deben reintentarse.
        """
        registros = self._validar_lista(registros)

        def orden(item: tuple[int, Any]) -> tuple[str, int]:
            data = item[1] if isinstance(item[1], dict) else {}
            # Por fecha y, en la misma fecha, ingresos antes que salidas.
            return str(data.get("fecha") or ""), 0 if str(data.get("mvto") or "").lower() == "ingreso" else 1

        importados, fallidos, pendientes = 0, [], []
        ordenados = sorted(enumerate(registros), key=orden)
        with self.transaccion() as repo:
            for posicion, (indice, data) in enumerate(ordenados):
                try:
                    with repo.session.begin_nested():
                        mov = Movimiento.from_dict(data)
                        mov.id = None
                        self._registrar(
                            repo, mov, usuario_id,
                            confirmar_reingreso=data.get("confirmarReingreso") is True,
                        )
                    importados += 1
                except ConfirmacionReingresoError as error:
                    pendientes = [item[0] for item in ordenados[posicion:]]
                    confirmacion = {"indice": indice, "error": str(error)}
                    break
                except (ValueError, LookupError) as error:
                    fallidos.append({"indice": indice, "error": str(error)})
            if importados:
                repo.registrar_auditoria(usuario_id, "movimientos.importar", f"{importados} importados, {len(fallidos)} rechazados")
        fallidos.sort(key=lambda fallo: fallo["indice"])
        resultado = {
            "importados": importados,
            "rechazados": len(fallidos),
            "fallidos": fallidos,
            "errores": [f"Registro {fallo['indice'] + 1}: {fallo['error']}" for fallo in fallidos[:20]],
        }
        if pendientes:
            resultado["confirmacion"] = confirmacion
            resultado["pendientes"] = pendientes
        return resultado

    def restaurar(self, registros: Any, usuario_id: Optional[int]) -> dict[str, Any]:
        """Reemplaza movimientos; los productos deben existir para conservar su categoría asignada."""
        registros = self._validar_lista(registros)
        validos, errores = [], []
        for numero, data in enumerate(registros, 1):
            try:
                mov = Movimiento.from_dict(data)
                self._validar_basico(mov)
                validos.append((mov.id or 0, numero, mov))
            except ValueError as error:
                errores.append(f"Registro {numero}: {error}")
        if not validos:
            raise ValueError("El backup no contiene registros válidos. " + " ".join(errores[:3]))

        with self.transaccion() as repo:
            repo.borrar_estados_lote()
            borrados = repo.borrar_movimientos()
            for _id, _numero, mov in sorted(validos, key=lambda item: item[:2]):
                producto, presentacion, ubicacion = self._resolver(repo, mov, bloquear=False, crear_faltantes=True)
                repo.agregar(self._nueva_fila(mov, mov.mvto, producto, presentacion, ubicacion, usuario_id, mov.traslado_id))
                if mov.mvto == "Ingreso":
                    self._asegurar_estado_lote(repo, producto, mov.lote)
            repo.registrar_auditoria(
                usuario_id, "movimientos.restaurar",
                f"{borrados} reemplazados por {len(validos)} del backup; {len(errores)} rechazados",
            )
        return {"importados": len(validos), "rechazados": len(errores), "errores": errores[:20]}

    def stock(self) -> list[dict[str, Any]]:
        with self.transaccion() as repo:
            return [
                {"posicion": posicion or SIN_UBICAR, "producto": producto, "categoria": categoria,
                 "presentacion": presentacion, "lote": lote, "cantidad": int(saldo)}
                for posicion, producto, categoria, presentacion, lote, saldo in repo.stock()
            ]

    def estadisticas(self) -> dict[str, dict[str, int]]:
        result = {product: {"125 kg": 0, "200 kg": 0, "Otra": 0} for product in ("Aluminio", "Magnesio")}
        with self.transaccion() as repo:
            for producto, presentacion, cantidad in repo.ingresos_por_producto():
                if producto in result:
                    clave = "125 kg" if "125" in presentacion else "200 kg" if "200" in presentacion else "Otra"
                    result[producto][clave] += int(cantidad or 0)
        return result

    def mapa_posiciones(self) -> dict[str, dict[str, Any]]:
        with self.transaccion() as repo:
            result = {
                ubicacion.codigo: {
                    "cantidad": 0,
                    "aluminioTotal": 0,
                    "magnesioTotal": 0,
                    "materiaPrimaTotal": 0,
                    "otroTotal": 0,
                    "peligrosa": ubicacion.peligrosa,
                    "tituloPeligro": ubicacion.titulo_peligro or "",
                }
                for ubicacion in repo.listar_ubicaciones()
            }
            for posicion, producto, categoria, _presentacion, _lote, saldo in repo.stock():
                if posicion is None:
                    continue
                item = result.setdefault(posicion, {
                    "cantidad": 0,
                    "aluminioTotal": 0,
                    "magnesioTotal": 0,
                    "materiaPrimaTotal": 0,
                    "otroTotal": 0,
                    "peligrosa": False,
                    "tituloPeligro": "",
                })
                cantidad = int(saldo)
                item["cantidad"] += cantidad
                if categoria == "materia_prima":
                    item["materiaPrimaTotal"] += cantidad
                elif producto == "Aluminio":
                    item["aluminioTotal"] += cantidad
                elif producto == "Magnesio":
                    item["magnesioTotal"] += cantidad
                else:
                    item["otroTotal"] += cantidad
        return result

    def estados_lotes(self) -> list[dict[str, Any]]:
        with self.transaccion() as repo:
            estados = []
            ahora = m.ahora()
            for producto_id, producto, categoria, lote, _saldo in repo.lotes_con_stock():
                producto_modelo = repo.producto_por_id(producto_id, bloquear=True)
                if producto_modelo is None:
                    continue
                estado = repo.estado_lote(producto_id, lote, bloquear=True)
                if estado is None:
                    estado = self._asegurar_estado_lote(repo, producto_modelo, lote)
                primer_ingreso = self._utc_datetime(estado.primer_ingreso_en)
                if not estado.manual and estado.estado == "cuarentena" and ahora >= primer_ingreso + timedelta(days=10):
                    estado.estado = "aprobado"
                    estado.actualizado_en = ahora
                    repo.registrar_auditoria(
                        None,
                        "lote.aprobacion_automatica",
                        f"{producto} lote {lote}: cuarentena a aprobado al cumplir 10 días",
                    )
                estados.append(self._serializar_estado_lote(estado, producto, categoria))
            return estados

    def actualizar_estado_lote(
        self, producto_nombre: Any, lote: Any, nuevo_estado: Any, usuario_id: Optional[int],
    ) -> dict[str, Any]:
        producto_nombre = self._validar_nombre(producto_nombre, 60)
        lote = self._validar_nombre(lote, 60).upper()
        nuevo_estado = str(nuevo_estado or "").strip().lower()
        if nuevo_estado not in ("cuarentena", "aprobado"):
            raise ValueError("El estado debe ser Cuarentena o Aprobado.")
        with self.transaccion() as repo:
            producto = repo.producto_por_nombre(producto_nombre, bloquear=True)
            if producto is None:
                raise LookupError(f"El producto '{producto_nombre}' no existe.")
            if repo.saldo_producto_lote(producto.id, lote) <= 0:
                raise ValueError(f"El lote {lote} no tiene existencias activas.")
            estado = self._asegurar_estado_lote(repo, producto, lote)
            estado.estado = nuevo_estado
            estado.manual = True
            estado.actualizado_en = m.ahora()
            repo.registrar_auditoria(
                usuario_id, "lote.estado",
                f"{producto.nombre} lote {lote}: estado manual {nuevo_estado}",
            )
            return self._serializar_estado_lote(estado, producto.nombre, producto.categoria)

    def actualizar_peligro_posicion(
        self, codigo: Any, peligrosa: Any, titulo: Any, usuario_id: Optional[int],
    ) -> dict[str, Any]:
        codigo = str(codigo or "").strip().upper()
        if not codigo or len(codigo) > 20:
            raise ValueError("La posición indicada no es válida.")
        if not isinstance(peligrosa, bool):
            raise ValueError("El estado de peligro debe ser verdadero o falso.")
        titulo = " ".join(str(titulo or "").split())
        if peligrosa and not titulo:
            raise ValueError("Escribe un título de advertencia para marcar la posición como peligrosa.")
        if len(titulo) > 100:
            raise ValueError("El título de advertencia no puede superar 100 caracteres.")
        if not peligrosa:
            titulo = ""
        with self.transaccion() as repo:
            ubicacion = repo.ubicacion_por_codigo(codigo)
            if ubicacion is None or not ubicacion.activo:
                raise LookupError(f"La posición '{codigo}' no existe.")
            ubicacion.peligrosa = peligrosa
            ubicacion.titulo_peligro = titulo or None
            repo.registrar_auditoria(
                usuario_id,
                "posicion.peligro",
                f"{codigo}: {'Peligrosa - ' + titulo if peligrosa else 'Advertencia retirada'}",
            )
            return {
                "codigo": ubicacion.codigo,
                "peligrosa": ubicacion.peligrosa,
                "tituloPeligro": ubicacion.titulo_peligro or "",
            }

    # --- Catálogos ---------------------------------------------------------

    def catalogos(self) -> dict[str, Any]:
        with self.transaccion() as repo:
            return {
                "productos": [
                    {"id": p.id, "nombre": p.nombre, "categoria": p.categoria, "activo": p.activo}
                    for p in repo.listar_productos()
                ],
                "presentaciones": [
                    {"nombre": p.nombre, "activo": p.activo}
                    for p in repo.listar_presentaciones()
                ],
                "ubicaciones": [u.codigo for u in repo.listar_ubicaciones()],
            }

    @staticmethod
    def _validar_nombre(nombre: Any, maximo: int) -> str:
        limpio = " ".join(str(nombre or "").split())
        if not 1 <= len(limpio) <= maximo:
            raise ValueError(f"El nombre debe tener entre 1 y {maximo} caracteres.")
        return limpio

    def crear_producto(self, nombre: Any, categoria: Any, usuario_id: Optional[int]) -> dict[str, Any]:
        nombre = self._validar_nombre(nombre, 60)
        categoria = str(categoria or "").strip()
        if categoria not in m.CATEGORIAS_PRODUCTO:
            raise ValueError(
                "La categoría debe ser Producto terminado, Materia prima, "
                "Producto rechazado u Otros."
            )
        with self.transaccion() as repo:
            if repo.producto_por_nombre(nombre):
                raise ConflictoError(f"El producto '{nombre}' ya existe.")
            repo.agregar(m.Producto(nombre=nombre, categoria=categoria))
            repo.registrar_auditoria(usuario_id, "catalogo.producto", f"Producto creado: {nombre} ({categoria})")
        return {"nombre": nombre, "categoria": categoria, "activo": True}

    def actualizar_producto(
        self, producto_id: int, cambios: dict[str, Any], usuario_id: Optional[int],
    ) -> dict[str, Any]:
        campos_permitidos = {"nombre", "categoria", "activo"}
        if not cambios or not set(cambios).issubset(campos_permitidos):
            raise ValueError("Indica nombre, categoría o estado para actualizar el producto.")
        with self.transaccion() as repo:
            producto = repo.producto_por_id(producto_id, bloquear=True)
            if producto is None:
                raise LookupError(f"El producto #{producto_id} no existe.")
            nombre_anterior = producto.nombre
            categoria_anterior = producto.categoria
            activo_anterior = producto.activo

            if "nombre" in cambios:
                nombre = self._validar_nombre(cambios["nombre"], 60)
                existente = repo.producto_por_nombre(nombre)
                if existente is not None and existente.id != producto.id:
                    raise ConflictoError(f"El producto '{nombre}' ya existe.")
                producto.nombre = nombre
            if "categoria" in cambios:
                categoria = str(cambios["categoria"] or "").strip()
                if categoria not in m.CATEGORIAS_PRODUCTO:
                    raise ValueError(
                        "La categoría debe ser Producto terminado, Materia prima, "
                        "Producto rechazado u Otros."
                    )
                producto.categoria = categoria
            if "activo" in cambios:
                if not isinstance(cambios["activo"], bool):
                    raise ValueError("El estado activo debe ser verdadero o falso.")
                producto.activo = cambios["activo"]

            repo.registrar_auditoria(
                usuario_id,
                "catalogo.producto.editar",
                f"Producto #{producto.id}: {nombre_anterior} ({categoria_anterior}, "
                f"{'activo' if activo_anterior else 'inactivo'}) -> "
                f"{producto.nombre} ({producto.categoria}, {'activo' if producto.activo else 'inactivo'})",
            )
            return {
                "id": producto.id,
                "nombre": producto.nombre,
                "categoria": producto.categoria,
                "activo": producto.activo,
            }

    def eliminar_producto(self, producto_id: int, usuario_id: Optional[int]) -> dict[str, Any]:
        with self.transaccion() as repo:
            producto = repo.producto_por_id(producto_id, bloquear=True)
            if producto is None:
                raise LookupError(f"El producto #{producto_id} no existe.")
            if producto.activo:
                producto.activo = False
                repo.registrar_auditoria(
                    usuario_id, "catalogo.producto.desactivar",
                    f"Producto desactivado: {producto.nombre} (#{producto.id})",
                )
            return {
                "id": producto.id,
                "nombre": producto.nombre,
                "categoria": producto.categoria,
                "activo": producto.activo,
            }

    def crear_presentacion(self, nombre: Any, usuario_id: Optional[int]) -> dict[str, Any]:
        nombre = self._validar_nombre(nombre, 30)
        with self.transaccion() as repo:
            if repo.presentacion_por_nombre(nombre):
                raise ConflictoError(f"La presentación '{nombre}' ya existe.")
            repo.agregar(m.Presentacion(nombre=nombre))
            repo.registrar_auditoria(usuario_id, "catalogo.presentacion", f"Presentación creada: {nombre}")
        return {"nombre": nombre, "activo": True}

    # --- Auditoría y ajustes -----------------------------------------------

    def auditoria(self, limite: int = 100) -> list[dict[str, Any]]:
        with self.transaccion() as repo:
            return [
                {"fecha": a.creado_en.isoformat(), "usuario": a.usuario.username if a.usuario else "",
                 "accion": a.accion, "detalle": a.detalle}
                for a in repo.listar_auditoria(max(1, min(limite, 500)))
            ]

    def obtener_secret_key_local(self) -> str:
        """Solo para desarrollo: en producción la clave llega por KHEMIK_SECRET_KEY."""
        with self.transaccion() as repo:
            valor = repo.obtener_ajuste("secret_key")
            if not valor:
                valor = secrets.token_hex(32)
                repo.guardar_ajuste("secret_key", valor)
            return valor
