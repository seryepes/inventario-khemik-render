import tempfile
import unittest
from datetime import timedelta
from pathlib import Path

from sqlalchemy import create_engine, select, text

from backend.database import inicializar_base
from backend.domain import Movimiento
from backend.models import EstadoLote, Movimiento as MovimientoModel, ahora
from backend.service import InventarioService


class InventarioServiceTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.session_factory = inicializar_base(f"sqlite:///{Path(self.temp_dir.name) / 'test.db'}")
        self.service = InventarioService(self.session_factory)

    def tearDown(self):
        self.session_factory.kw["bind"].dispose()
        self.temp_dir.cleanup()

    def movimiento(self, **changes):
        data = {"fecha": "2026-01-01", "mvto": "Ingreso", "posicion": "1A", "producto": "Aluminio", "presentacion": "125 kg", "lote": "L-1", "cantidad": 2}
        data.update(changes)
        return data

    def guardar(self, **changes):
        return self.service.guardar_movimiento(self.movimiento(**changes), None)

    def test_ingreso_y_stock(self):
        self.guardar()
        self.assertEqual(self.service.stock()[0]["cantidad"], 2)

    def test_presentacion_en_kg_ingresada_manualmente_funciona_en_ambas_categorias(self):
        for producto, posicion, lote in (
            ("Aluminio", "1A", "A-50"),
            ("Otro", "1B", "MP-50"),
        ):
            with self.subTest(producto=producto):
                movimiento = self.service.guardar_movimiento(
                    self.movimiento(
                        producto=producto,
                        posicion=posicion,
                        lote=lote,
                        presentacion="50 kg",
                        crearPresentacionManual=True,
                    ),
                    None,
                )
                self.assertEqual(movimiento["presentacion"], "50 kg")
                self.assertEqual(movimiento["producto"], producto)

        self.assertIn(
            "50 kg",
            [presentacion["nombre"] for presentacion in self.service.catalogos()["presentaciones"]],
        )

    def test_presentacion_manual_superior_a_30_caracteres_es_rechazada(self):
        with self.assertRaisesRegex(ValueError, "entre 1 y 30 caracteres"):
            self.service.guardar_movimiento(
                self.movimiento(presentacion="P" * 31, crearPresentacionManual=True),
                None,
            )

    def test_catalogo_acepta_producto_rechazado_y_otros(self):
        for categoria in ("producto_rechazado", "otros"):
            with self.subTest(categoria=categoria):
                creado = self.service.crear_producto(
                    f"Producto {categoria}",
                    categoria,
                    None,
                )
                self.assertEqual(creado["categoria"], categoria)

        productos = self.service.catalogos()["productos"]
        categorias = {producto["categoria"] for producto in productos}
        self.assertTrue({"producto_rechazado", "otros"} <= categorias)

    def test_ubicacion_no_comparte_capacidad_entre_hidroxidos_y_no_cuenta_otros(self):
        posicion = "1A"
        self.guardar(posicion=posicion, cantidad=3)
        with self.assertRaisesRegex(ValueError, "no se pueden mezclar productos"):
            self.guardar(posicion=posicion, producto="Magnesio", lote="M-1", cantidad=2)
        self.guardar(posicion=posicion, producto="Otro", presentacion="Otra", lote="O-1", cantidad=8)
        self.guardar(posicion=posicion, lote="L-2", cantidad=2)

        stock = [item for item in self.service.stock() if item["posicion"] == posicion]
        self.assertEqual({item["producto"] for item in stock}, {"Aluminio", "Otro"})
        self.assertEqual(sum(item["cantidad"] for item in stock), 13)
        with self.assertRaisesRegex(ValueError, "1A.*[Cc]apacidad|[Cc]apacidad.*1A"):
            self.guardar(posicion=posicion, lote="L-2", cantidad=1)

    def test_limites_y_sugerencias_excluyen_posiciones_ocupadas_o_peligrosas(self):
        self.guardar(posicion="1A", presentacion="200 kg", cantidad=4)
        self.guardar(posicion="1B", producto="Magnesio", presentacion="125 kg", cantidad=1)
        self.service.actualizar_peligro_posicion("1C", True, "Peligro", None)
        with self.assertRaises(ValueError) as error:
            self.guardar(posicion="1A", presentacion="200 kg", lote="L-2", cantidad=2)
        mensaje = str(error.exception)
        self.assertIn("1A", mensaje)
        self.assertIn("1D", mensaje)
        self.assertIn("PISO PLANTA1", mensaje)
        self.assertNotIn("1B", mensaje)
        self.assertNotIn("1C", mensaje)

    def test_se_pueden_mezclar_presentaciones_del_mismo_hidroxido_hasta_cinco_canecas(self):
        self.guardar(presentacion="125 kg", cantidad=2)
        self.guardar(presentacion="200 kg", lote="L-2", cantidad=2)
        self.service.crear_producto("Hidróxido de aluminio", "producto_terminado", None)
        self.guardar(
            producto="Hidróxido de aluminio",
            presentacion="200 kg",
            lote="L-3",
            cantidad=1,
        )
        with self.assertRaisesRegex(ValueError, "capacidad máxima de 5 canecas"):
            self.guardar(presentacion="125 kg", lote="L-4", cantidad=1)
        with self.assertRaisesRegex(ValueError, "no se pueden mezclar productos"):
            self.guardar(producto="Magnesio", lote="M-1", cantidad=1)

    def test_traslado_importacion_y_eliminacion_validan_capacidad(self):
        self.guardar(posicion="1A", cantidad=5)
        self.guardar(posicion="1B", lote="L-2", cantidad=1)
        with self.assertRaises(ValueError):
            self.service.guardar_traslado(self.movimiento(posicion="1B", posicionDestino="1A", lote="L-2", cantidad=1), None)
        resultado = self.service.importar([self.movimiento(posicion="1A", lote="L-3", cantidad=1)], None)
        self.assertEqual(resultado["rechazados"], 1)
        salida = self.guardar(mvto="Salida", cantidad=1)
        self.guardar(lote="L-4", cantidad=1)
        with self.assertRaises(ValueError):
            self.service.eliminar(salida["id"], None)
        self.assertEqual(sum(item["cantidad"] for item in self.service.stock() if item["posicion"] == "1A"), 5)

    def test_nombres_completos_y_categoria_de_producto_terminado(self):
        self.service.crear_producto("Hidróxido de aluminio", "producto_terminado", None)
        self.service.crear_producto("Hidróxido de magnesio", "materia_prima", None)
        self.guardar(producto="Hidróxido de aluminio", cantidad=5)
        self.guardar(producto="Hidróxido de magnesio", lote="MP", cantidad=10)
        with self.assertRaises(ValueError):
            self.guardar(producto="Magnesio", lote="M-1", cantidad=1)

    def test_datos_restaurados_sobrecargados_pueden_reducirse_pero_no_empeorar(self):
        self.service.restaurar([self.movimiento(cantidad=7)], None)
        registro = self.service.listar()[0]
        with self.assertRaises(ValueError):
            self.guardar(lote="L-2", cantidad=1)
        editado = self.service.guardar_movimiento({**registro, "cantidad": 6}, None)
        self.assertEqual(editado["cantidad"], 6)

    def test_sugerencias_para_cantidad_superior_al_limite_solo_incluyen_piso(self):
        with self.assertRaises(ValueError) as error:
            self.guardar(cantidad=6)
        mensaje = str(error.exception)
        self.assertIn("PISO PLANTA1", mensaje)
        self.assertNotIn("1B", mensaje)

    def test_posicion_de_piso_no_tiene_limite_total_de_unidades(self):
        self.guardar(posicion="PISO PLANTA1", cantidad=10001)
        self.guardar(posicion="PISO PLANTA1", presentacion="200 kg", lote="L-2", cantidad=1)
        stock = [item for item in self.service.stock() if item["posicion"] == "PISO PLANTA1"]
        self.assertEqual(sum(item["cantidad"] for item in stock), 10002)

    def test_traslado_permite_destino_con_otro_producto(self):
        self.guardar(posicion="1A")
        self.guardar(posicion="PISO PLANTA2", producto="Magnesio", lote="M-1")

        self.service.guardar_traslado(
            self.movimiento(posicion="1A", posicionDestino="PISO PLANTA2"), None,
        )
        stock_destino = [item for item in self.service.stock() if item["posicion"] == "PISO PLANTA2"]
        self.assertEqual({item["producto"] for item in stock_destino}, {"Aluminio", "Magnesio"})

    def test_posiciones_de_piso_quedan_en_catalogo_y_mapa(self):
        catalogo = self.service.catalogos()
        mapa = self.service.mapa_posiciones()

        self.assertIn("PISO PLANTA1", catalogo["ubicaciones"])
        self.assertIn("PISO PLANTA2", catalogo["ubicaciones"])
        self.assertEqual(mapa["PISO PLANTA1"]["cantidad"], 0)
        self.assertEqual(mapa["PISO PLANTA2"]["cantidad"], 0)

    def test_posicion_peligrosa_guarda_y_retorna_titulo_y_color(self):
        self.guardar(posicion="1A", producto="Otro", presentacion="Otra")
        posicion = self.service.actualizar_peligro_posicion(
            "1A", True, "Material inflamable", None,
        )
        self.assertEqual(posicion, {
            "codigo": "1A",
            "peligrosa": True,
            "tituloPeligro": "Material inflamable",
        })
        self.assertTrue(self.service.mapa_posiciones()["1A"]["peligrosa"])
        self.assertEqual(self.service.mapa_posiciones()["1A"]["tituloPeligro"], "Material inflamable")
        self.assertEqual(self.service.mapa_posiciones()["1A"]["materiaPrimaTotal"], 2)

        with self.assertRaisesRegex(ValueError, "título"):
            self.service.actualizar_peligro_posicion("1A", True, "", None)
        with self.assertRaisesRegex(LookupError, "no existe"):
            self.service.actualizar_peligro_posicion("99Z", True, "Peligro", None)

        retirada = self.service.actualizar_peligro_posicion("1A", False, "", None)
        self.assertFalse(retirada["peligrosa"])
        self.assertEqual(retirada["tituloPeligro"], "")

    def test_migracion_agrega_campos_de_peligro_a_ubicaciones_existentes(self):
        legacy_path = Path(self.temp_dir.name) / "legacy_locations.db"
        engine = create_engine(f"sqlite:///{legacy_path}")
        with engine.begin() as connection:
            connection.execute(text(
                "CREATE TABLE ubicaciones (id INTEGER PRIMARY KEY, codigo VARCHAR(20) UNIQUE, "
                "fila INTEGER, columna VARCHAR(2), activo BOOLEAN)"
            ))
            connection.execute(text(
                "INSERT INTO ubicaciones (codigo, fila, columna, activo) VALUES ('1A', 1, 'A', 1)"
            ))
        engine.dispose()

        legacy_factory = inicializar_base(f"sqlite:///{legacy_path}")
        try:
            legacy_service = InventarioService(legacy_factory)
            self.assertFalse(legacy_service.mapa_posiciones()["1A"]["peligrosa"])
            self.assertEqual(legacy_service.mapa_posiciones()["1A"]["tituloPeligro"], "")
            legacy_service.actualizar_peligro_posicion("1A", True, "Alerta", None)
            self.assertTrue(legacy_service.mapa_posiciones()["1A"]["peligrosa"])
        finally:
            legacy_factory.kw["bind"].dispose()

    def test_editar_ingreso_no_puede_superar_el_limite(self):
        creado = self.guardar(cantidad=5)
        with self.assertRaises(ValueError):
            self.service.guardar_movimiento({**self.movimiento(cantidad=6), "id": creado["id"]}, None)
        editado = self.service.guardar_movimiento({**self.movimiento(cantidad=4), "id": creado["id"]}, None)
        self.assertEqual(editado["cantidad"], 4)

    def test_editar_salida_no_puede_devolver_stock_a_una_posicion_llena(self):
        self.guardar(cantidad=5)
        salida = self.guardar(mvto="Salida", cantidad=2)
        self.guardar(lote="L-2", cantidad=2)
        with self.assertRaises(ValueError):
            self.service.guardar_movimiento({**salida, "cantidad": 1}, None)
        self.assertEqual(sum(item["cantidad"] for item in self.service.stock()), 5)

    def test_salida_sin_stock_es_rechazada(self):
        self.guardar(cantidad=2)
        with self.assertRaisesRegex(ValueError, "Stock insuficiente"):
            self.guardar(mvto="Salida", cantidad=3)

    def test_no_se_elimina_ingreso_con_salidas_posteriores(self):
        ingreso = self.guardar(cantidad=2)
        self.guardar(mvto="Salida", cantidad=2)
        with self.assertRaisesRegex(ValueError, "Stock insuficiente"):
            self.service.eliminar(ingreso["id"], None)

    def test_reingreso_requiere_confirmacion_tras_salida_parcial_o_total(self):
        self.guardar(cantidad=2)
        self.guardar(mvto="Salida", cantidad=1)
        with self.assertRaisesRegex(ValueError, "ya registró una salida"):
            self.guardar(posicion="3C", cantidad=1)
        with self.assertRaisesRegex(ValueError, "ya registró una salida"):
            self.guardar(posicion="3C", cantidad=1, confirmarReingreso="true")
        self.guardar(mvto="Salida", cantidad=1)
        self.assertEqual(self.service.stock(), [])
        self.guardar(posicion="3C", cantidad=1, confirmarReingreso=True)
        self.assertEqual(self.service.stock()[0]["cantidad"], 1)

    def test_confirmacion_no_omite_otras_reglas(self):
        self.guardar(cantidad=1)
        self.guardar(mvto="Salida", cantidad=1)
        self.guardar(lote="L-2", cantidad=5)
        with self.assertRaisesRegex(ValueError, "capacidad"):
            self.guardar(cantidad=1, confirmarReingreso=True)
        self.assertEqual(sum(fila["cantidad"] for fila in self.service.stock()), 5)

    def test_reingreso_solo_exige_confirmacion_para_mismo_producto_y_presentacion(self):
        self.guardar(cantidad=1)
        self.guardar(mvto="Salida", cantidad=1)
        self.guardar(presentacion="200 kg", cantidad=1)
        self.guardar(posicion="2A", producto="Magnesio", cantidad=1)
        self.guardar(posicion="3A", lote="-", cantidad=1)
        self.guardar(posicion="3A", lote="-", mvto="Salida", cantidad=1)
        self.guardar(posicion="3A", lote="-", cantidad=1)

    def test_importacion_se_pausa_y_continua_en_orden_al_confirmar(self):
        registros = [
            self.movimiento(cantidad=1, fecha="2026-01-01"),
            self.movimiento(mvto="Salida", cantidad=1, fecha="2026-01-02"),
            self.movimiento(cantidad=1, fecha="2026-01-03"),
            self.movimiento(mvto="Salida", cantidad=1, fecha="2026-01-04"),
        ]
        resultado = self.service.importar(registros, None)
        self.assertEqual(resultado["importados"], 2)
        self.assertEqual(resultado["pendientes"], [2, 3])
        self.assertEqual(resultado["confirmacion"]["indice"], 2)
        self.assertEqual(self.service.stock(), [])
        restantes = [{**registros[2], "confirmarReingreso": True}, registros[3]]
        resultado = self.service.importar(restantes, None)
        self.assertEqual((resultado["importados"], resultado["rechazados"]), (2, 0))
        self.assertNotIn("confirmacion", resultado)
        self.assertEqual(self.service.stock(), [])

    def test_importacion_devuelve_indices_pendientes_en_orden_de_fecha(self):
        self.guardar(cantidad=1)
        self.guardar(mvto="Salida", cantidad=1)
        registros = [
            self.movimiento(mvto="Salida", fecha="2026-01-03", cantidad=1),
            self.movimiento(fecha="2026-01-02", cantidad=1),
            self.movimiento(fecha="2026-01-01", lote="L-2", cantidad=1),
        ]
        resultado = self.service.importar(registros, None)
        self.assertEqual(resultado["importados"], 1)
        self.assertEqual(resultado["confirmacion"]["indice"], 1)
        self.assertEqual(resultado["pendientes"], [1, 0])

    def test_traslado_mueve_stock_y_elimina_en_conjunto(self):
        self.guardar(cantidad=2)
        traslado = self.service.guardar_traslado(self.movimiento(posicionDestino="2B", cantidad=1), None)
        self.assertEqual(len(traslado), 2)
        stock = {(row["posicion"], row["cantidad"]) for row in self.service.stock()}
        self.assertEqual(stock, {("1A", 1), ("2B", 1)})
        # Un traslado no cuenta como salida de bodega: el lote puede seguir ingresando.
        self.guardar(posicion="3C", cantidad=1)
        self.service.eliminar(traslado[0]["id"], None)
        self.assertEqual(len(self.service.listar()), 2)

    def test_traslado_no_se_edita_como_movimiento(self):
        self.guardar(cantidad=2)
        traslado = self.service.guardar_traslado(self.movimiento(posicionDestino="2B", cantidad=1), None)
        with self.assertRaisesRegex(ValueError, "no se editan"):
            self.service.guardar_movimiento({**self.movimiento(), "id": traslado[1]["id"]}, None)

    def test_posicion_se_normaliza_y_debe_existir(self):
        self.assertEqual(self.guardar(posicion="a12")["posicion"], "12A")
        self.assertEqual(Movimiento.normalizar_posicion("12-c"), "12C")
        with self.assertRaisesRegex(ValueError, "no existe"):
            self.guardar(posicion="99Z")

    def test_producto_debe_estar_en_catalogo(self):
        with self.assertRaisesRegex(ValueError, "no está registrado"):
            self.guardar(producto="Cobre")
        self.service.crear_producto("Cobre", "materia_prima", None)
        self.assertEqual(self.guardar(producto="cobre")["producto"], "Cobre")

    def test_lote_nuevo_ingresa_en_cuarentena_y_se_aprueba_a_los_diez_dias(self):
        self.guardar()
        estados = self.service.estados_lotes()
        self.assertEqual(len(estados), 1)
        self.assertEqual(estados[0]["estado"], "cuarentena")
        self.assertFalse(estados[0]["manual"])

        with self.session_factory.begin() as session:
            estado = session.scalar(select(EstadoLote).where(EstadoLote.lote == "L-1"))
            estado.primer_ingreso_en = ahora() - timedelta(days=10)

        estados = self.service.estados_lotes()
        self.assertEqual(estados[0]["estado"], "aprobado")
        with self.session_factory() as session:
            estado = session.scalar(select(EstadoLote).where(EstadoLote.lote == "L-1"))
            self.assertEqual(estado.estado, "aprobado")
        self.assertEqual(self.service.auditoria()[0]["accion"], "lote.aprobacion_automatica")

    def test_lote_existente_sin_estado_se_reconstruye_desde_su_primer_ingreso(self):
        self.guardar()
        with self.session_factory.begin() as session:
            session.execute(EstadoLote.__table__.delete())
            movimiento = session.scalar(select(MovimientoModel).where(MovimientoModel.lote == "L-1"))
            movimiento.creado_en = ahora() - timedelta(days=12)

        estados = self.service.estados_lotes()
        self.assertEqual(estados[0]["estado"], "aprobado")
        self.assertFalse(estados[0]["manual"])

    def test_cambio_manual_persiste_y_se_aplica_al_lote_completo(self):
        self.guardar()
        self.guardar(posicion="2A", presentacion="200 kg", cantidad=1)
        manual = self.service.actualizar_estado_lote("Aluminio", "L-1", "aprobado", None)
        self.assertTrue(manual["manual"])

        with self.session_factory.begin() as session:
            estado = session.scalar(select(EstadoLote).where(EstadoLote.lote == "L-1"))
            estado.primer_ingreso_en = ahora() - timedelta(days=20)

        estados = self.service.estados_lotes()
        self.assertEqual(len(estados), 1)
        self.assertEqual(estados[0]["estado"], "aprobado")
        self.assertTrue(estados[0]["manual"])

        self.service.actualizar_estado_lote("Aluminio", "L-1", "cuarentena", None)
        self.assertEqual(self.service.estados_lotes()[0]["estado"], "cuarentena")

    def test_estado_de_lote_desaparece_al_agotar_todas_sus_posiciones(self):
        self.guardar()
        self.guardar(posicion="2A", cantidad=1)
        self.assertEqual(len(self.service.estados_lotes()), 1)
        self.service.guardar_movimiento(self.movimiento(posicion="1A", mvto="Salida", cantidad=2), None)
        self.assertEqual(len(self.service.estados_lotes()), 1)
        self.service.guardar_movimiento(self.movimiento(posicion="2A", mvto="Salida", cantidad=1), None)
        self.assertEqual(self.service.estados_lotes(), [])

    def test_catalogo_y_creacion_de_producto_incluyen_categoria(self):
        productos = {p["nombre"]: p["categoria"] for p in self.service.catalogos()["productos"]}
        self.assertEqual(productos["Aluminio"], "producto_terminado")
        self.assertEqual(productos["Magnesio"], "producto_terminado")
        self.assertEqual(productos["Otro"], "materia_prima")

        with self.assertRaisesRegex(ValueError, "categoría"):
            self.service.crear_producto("Cobre", "sin_categoria", None)
        creado = self.service.crear_producto("Cobre", "materia_prima", None)
        self.assertEqual(creado["categoria"], "materia_prima")

    def test_migracion_clasifica_productos_existentes_sin_categoria(self):
        legacy_path = Path(self.temp_dir.name) / "legacy.db"
        engine = create_engine(f"sqlite:///{legacy_path}")
        with engine.begin() as connection:
            connection.execute(text(
                "CREATE TABLE productos (id INTEGER PRIMARY KEY, nombre VARCHAR(60) UNIQUE, "
                "activo BOOLEAN, creado_en DATETIME)"
            ))
            connection.execute(text(
                "INSERT INTO productos (nombre, activo) VALUES "
                "('Aluminio', 1), ('Magnesio', 1), ('Otro', 1)"
            ))
        engine.dispose()

        legacy_factory = inicializar_base(f"sqlite:///{legacy_path}")
        try:
            with legacy_factory() as session:
                from backend.models import Producto
                productos = {p.nombre: p.categoria for p in session.query(Producto).all()}
            self.assertEqual(productos, {
                "Aluminio": "producto_terminado",
                "Magnesio": "producto_terminado",
                "Otro": "materia_prima",
            })
        finally:
            legacy_factory.kw["bind"].dispose()

    def test_importar_acepta_validos_y_reporta_rechazados(self):
        resultado = self.service.importar([
            self.movimiento(mvto="Salida", cantidad=1, fecha="2026-01-02"),
            self.movimiento(cantidad=2),
            self.movimiento(producto="Inexistente"),
        ], None)
        self.assertEqual(resultado["importados"], 2)
        self.assertEqual(resultado["rechazados"], 1)
        self.assertTrue(any("Registro 3" in error for error in resultado["errores"]))
        self.assertEqual({fila["indice"] for fila in resultado["fallidos"]}, {2})

    def test_lote_de_importacion_sin_validos_devuelve_detalle(self):
        resultado = self.service.importar([self.movimiento(posicion="99Z"), self.movimiento(cantidad=0)], None)
        self.assertEqual((resultado["importados"], resultado["rechazados"]), (0, 2))
        self.assertEqual([f["indice"] for f in resultado["fallidos"]], [0, 1])
        self.assertIn("no existe", resultado["fallidos"][0]["error"])

    def test_restaurar_reemplaza_y_completa_catalogos(self):
        self.guardar()
        self.service.crear_producto("Zinc", "materia_prima", None)
        resultado = self.service.restaurar([
            {**self.movimiento(producto="Zinc", posicion="PATIO"), "id": 7},
            self.movimiento(cantidad=0),
        ], None)
        self.assertEqual((resultado["importados"], resultado["rechazados"]), (1, 1))
        movimientos = self.service.listar()
        self.assertEqual(len(movimientos), 1)
        self.assertEqual((movimientos[0]["producto"], movimientos[0]["posicion"]), ("Zinc", "PATIO"))

    def test_auditoria_registra_operaciones(self):
        self.guardar()
        self.assertEqual(self.service.auditoria()[0]["accion"], "movimiento.crear")
        movimiento = self.service.listar()[0]
        self.assertTrue(movimiento["creadoEn"])


if __name__ == "__main__":
    unittest.main()
